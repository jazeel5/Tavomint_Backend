import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  resetTables,
  preservedTables,
} from '../src/modules/admin/data-reset.js';

// Called only at the end of the disposable database integration suite.
export async function verifyDataReset({
  test,
  admin,
  BrowserSession,
  appPool,
  credentials,
}) {
  const dbName = (await appPool.query('SELECT current_database() AS name'))
    .rows[0].name;
  assert.match(
    dbName,
    /^poss_test_[a-f0-9]{20}$/,
    'Never run reset tests against restaurant data'
  );
  await admin.login(credentials.email, credentials.password);
  const body = (review) => ({
    requestId: review.requestId,
    reviewToken: review.reviewToken,
    confirmation: 'DELETE ALL DATA',
    currentPassword: credentials.password,
  });
  const preview = () => admin.call('GET', '/data-reset/preview');
  const countOrders = async () =>
    Number(
      (await appPool.query('SELECT count(*) AS count FROM orders')).rows[0]
        .count
    );
  let review;
  await test('Only administrators can preview or reset data; password, CSRF and typed confirmation are required', async () => {
    for (const role of ['manager', 'cashier', 'waiter', 'kitchen']) {
      const email = `reset-${role}@example.test`,
        password = `Test-${randomUUID()}`;
      await admin.call(
        'POST',
        '/staff',
        { name: `Reset ${role}`, email, password, role },
        201
      );
      const session = new BrowserSession();
      await session.login(email, password);
      await session.call('GET', '/data-reset/preview', undefined, 403);
      await session.call('POST', '/data-reset', {}, 403);
    }
    review = await preview();
    assert.equal(review.groups.length, 8);
    const count = await countOrders();
    assert.ok(count > 0);
    await admin.call(
      'POST',
      '/data-reset',
      { ...body(review), confirmation: 'delete' },
      400
    );
    await admin.call(
      'POST',
      '/data-reset',
      { ...body(review), currentPassword: 'wrong' },
      400
    );
    await admin.call('POST', '/data-reset', body(review), 403, { csrf: false });
    assert.equal(await countOrders(), count);
  });
  await test('Reset fails closed on unknown schema, changed data, and in-progress printing', async () => {
    await appPool.query('CREATE TABLE future_feature(id integer)');
    await admin.call('GET', '/data-reset/preview', undefined, 409);
    await appPool.query('DROP TABLE future_feature');
    review = await preview();
    await appPool.query(
      "INSERT INTO customers(name) VALUES('Changed since review')"
    );
    await admin.call('POST', '/data-reset', body(review), 409);
    await appPool.query(
      "UPDATE print_jobs SET status='failed',finished_at=now() WHERE status IN ('claimed','printing')"
    );
    const job = (await appPool.query('SELECT id FROM print_jobs LIMIT 1'))
      .rows[0];
    assert.ok(job);
    await appPool.query("UPDATE print_jobs SET status='printing' WHERE id=$1", [
      job.id,
    ]);
    review = await preview();
    assert.equal(review.activePrintJobs, 1);
    await admin.call('POST', '/data-reset', body(review), 409);
    await appPool.query("UPDATE print_jobs SET status='failed' WHERE id=$1", [
      job.id,
    ]);
  });
  await test('Reset rolls back every table if any step fails', async () => {
    review = await preview();
    const count = await countOrders();
    await appPool.query(`CREATE FUNCTION reject_reset_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Simulated reset failure'; END $$;
      CREATE TRIGGER reject_reset_test BEFORE UPDATE ON inventory FOR EACH ROW EXECUTE FUNCTION reject_reset_test()`);
    await admin.call('POST', '/data-reset', body(review), 500);
    assert.equal(await countOrders(), count);
    assert.equal(
      Number(
        (await appPool.query('SELECT count(*) AS count FROM data_resets'))
          .rows[0].count
      ),
      0
    );
    await appPool.query(
      'DROP TRIGGER reject_reset_test ON inventory; DROP FUNCTION reject_reset_test()'
    );
  });
  const immutable = preservedTables.filter(
    (table) =>
      ![
        'users',
        'employees',
        'inventory',
        'dining_tables',
        'sessions',
        'data_resets',
      ].includes(table)
  );
  const snapshot = async (table) =>
    (
      await appPool.query(
        `SELECT row_to_json(t) AS row FROM "${table}" t ORDER BY row_to_json(t)::text`
      )
    ).rows;
  const before = Object.fromEntries(
    await Promise.all(
      immutable.map(async (table) => [table, await snapshot(table)])
    )
  );
  const employees = (
    await appPool.query(
      'SELECT id,name,phone,monthly_salary_cents,linked_user_id,active FROM employees ORDER BY id'
    )
  ).rows;
  const users = (
    await appPool.query(
      'SELECT id,name,email,password_hash,active,role FROM users ORDER BY id'
    )
  ).rows;
  const identity = (
    await appPool.query('SELECT last_value FROM orders_number_seq')
  ).rows[0].last_value;
  const other = new BrowserSession();
  await other.login(credentials.email, credentials.password);
  const currentUser = (await admin.call('GET', '/auth/me')).user;
  const sessionVersion = (
    await appPool.query('SELECT session_version FROM users WHERE id=$1', [
      currentUser.id,
    ])
  ).rows[0].session_version;
  const { staffRequestContext } = await import('../src/db/request-context.js');
  const { transaction } = await import('../src/db/pool.js');
  let result;
  await test('Reset clears business records atomically and preserves menu, employees, access and configuration', async () => {
    review = await preview();
    let unlock, entered;
    const gate = new Promise((resolve) => {
      unlock = resolve;
    });
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const inFlight = transaction(async () => {
      entered();
      await gate;
    });
    await started;
    const pendingReset = admin.call('POST', '/data-reset', body(review));
    let waiting = false;
    try {
      for (let i = 0; i < 100; i++) {
        const blocked = await appPool.query(
          "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE 'SELECT pg_advisory_xact_lock(%'"
        );
        if (blocked.rows[0].count) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(
        waiting,
        'Reset must wait for the existing business transaction'
      );
      const staleWrite = assert.rejects(
        staffRequestContext.run(
          { userId: currentUser.id, sessionVersion },
          () =>
            transaction((db) =>
              db.query(
                "INSERT INTO customers(name) VALUES('Queued before reset completed')"
              )
            )
        ),
        (error) => error.status === 401
      );
      unlock();
      await inFlight;
      result = await pendingReset;
      await staleWrite;
    } finally {
      unlock();
      await inFlight;
    }
    assert.equal(result.alreadyCompleted, false);
    for (const table of resetTables) {
      const count = Number(
        (await appPool.query(`SELECT count(*) AS count FROM "${table}"`))
          .rows[0].count
      );
      assert.equal(count, table === 'audit_log' ? 1 : 0, table);
    }
    for (const table of immutable)
      assert.deepEqual(await snapshot(table), before[table], table);
    assert.deepEqual(
      (
        await appPool.query(
          'SELECT id,name,phone,monthly_salary_cents,linked_user_id,active FROM employees ORDER BY id'
        )
      ).rows,
      employees
    );
    assert.deepEqual(
      (
        await appPool.query(
          'SELECT id,name,email,password_hash,active,role FROM users ORDER BY id'
        )
      ).rows,
      users
    );
    assert.equal(
      (await appPool.query('SELECT last_value FROM orders_number_seq')).rows[0]
        .last_value,
      identity
    );
    assert.equal(
      Number(
        (
          await appPool.query(
            'SELECT count(*) AS count FROM inventory WHERE quantity<>0'
          )
        ).rows[0].count
      ),
      0
    );
    assert.equal(
      Number(
        (
          await appPool.query(
            "SELECT count(*) AS count FROM employees WHERE attendance_start_on < (now() AT TIME ZONE 'Asia/Kolkata')::date"
          )
        ).rows[0].count
      ),
      0
    );
    await other.call('POST', '/customers', { name: 'Stale request' }, 403);
    await admin.call('GET', '/auth/me', undefined, 401);
    await assert.rejects(
      staffRequestContext.run({ userId: currentUser.id, sessionVersion }, () =>
        transaction((db) =>
          db.query(
            "INSERT INTO customers(name) VALUES('Already authenticated before reset')"
          )
        )
      ),
      (error) => error.status === 401
    );
  });
  await test('Reset retries after signing back in cannot delete newly created data', async () => {
    await admin.login(credentials.email, credentials.password);
    const bootstrap = await admin.call('GET', '/bootstrap');
    assert.ok(bootstrap.menuItems.length > 0);
    assert.equal(bootstrap.customers.length, 0);
    const customer = await admin.call(
      'POST',
      '/customers',
      { name: 'New after reset' },
      201
    );
    const replay = await admin.call('POST', '/data-reset', body(review));
    assert.equal(replay.alreadyCompleted, true);
    assert.equal(replay.resetId, result.resetId);
    assert.equal(
      (
        await appPool.query(
          'SELECT count(*)::integer AS count FROM customers WHERE id=$1',
          [customer.id]
        )
      ).rows[0].count,
      1
    );
    assert.equal(
      (
        await appPool.query(
          'SELECT count(*)::integer AS count FROM data_resets'
        )
      ).rows[0].count,
      1
    );
    await admin.call('GET', '/reports');
    await admin.call('GET', '/attendance');
    await admin.call('GET', '/printing/status');
    await admin.call('POST', '/auth/logout', {});
  });
}
