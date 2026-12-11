import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

// Only the disposable integration harness calls this helper. It never connects
// to a restaurant printer or any database outside that harness.
export async function verifyCompanies({
  test,
  admin,
  BrowserSession,
  appPool,
  baseUrl,
  credentials,
}) {
  assert.match(
    (await appPool.query('SELECT current_database() AS name')).rows[0].name,
    /^poss_test_[a-f0-9]{20}$/,
    'Company tests must use a disposable database.'
  );
  const { rawPool, pool, transaction } = await import('../src/db/pool.js');
  const { withCompany } =
    await import('../src/modules/companies/company-context.js');
  const { provisionCompany } =
    await import('../src/modules/companies/provision.js');
  const owner = new BrowserSession();
  await owner.login(credentials.email, credentials.password);
  const original = (
    await rawPool.query(
      `SELECT id,name,slug,schema_name AS "schemaName",is_default AS "isDefault",active
       FROM tavomint_control.companies WHERE is_default`
    )
  ).rows[0];
  const sourceOwner = (
    await rawPool.query('SELECT * FROM public.users WHERE email=$1', [
      credentials.email,
    ])
  ).rows[0];
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const mainCall = (method, path, body, expected = 200) =>
    admin.call(method, path, body, expected, {
      headers: { 'X-Company-Id': original.id },
    });
  let company, category, item, order, guestLink, agent, outsider;
  const companyCall = (method, path, body, expected = 200) =>
    owner.call(method, path, body, expected, {
      headers: { 'X-Company-Id': company.id },
    });
  const scoped = (fn) => withCompany(company, fn);
  const publicOrdersBefore = Number(
    (await rawPool.query('SELECT count(*) AS count FROM public.orders')).rows[0]
      .count
  );
  const companyRows = async () =>
    Number(
      (
        await rawPool.query(
          'SELECT count(*) AS count FROM tavomint_control.companies'
        )
      ).rows[0].count
    );

  await test('Owners provision an isolated company with no copied menu, staff payroll or business history', async () => {
    const result = await mainCall(
      'POST',
      '/companies',
      { name: 'Juice company test', slug: `juice-${suffix}` },
      201
    );
    company = (
      await rawPool.query(
        `SELECT id,name,slug,schema_name AS "schemaName",is_default AS "isDefault",active
         FROM tavomint_control.companies WHERE id=$1`,
        [result.company.id]
      )
    ).rows[0];
    assert.equal(result.company.schemaName, undefined);
    assert.equal(company.isDefault, false);
    const counts = await scoped(
      async () =>
        (
          await pool.query(`SELECT
          (SELECT count(*)::integer FROM menu_items) AS menu,
          (SELECT count(*)::integer FROM orders) AS orders,
          (SELECT count(*)::integer FROM employees) AS employees,
          (SELECT count(*)::integer FROM users) AS users,
          (SELECT count(*)::integer FROM kitchens) AS kitchens,
          (SELECT count(*)::integer FROM access_roles) AS roles,
          (SELECT restaurant_name FROM settings) AS name`)
        ).rows[0]
    );
    assert.deepEqual(counts, {
      menu: 0,
      orders: 0,
      employees: 0,
      users: 1,
      kitchens: 1,
      roles: 5,
      name: 'Juice company test',
    });
    await mainCall(
      'POST',
      '/companies',
      { name: 'Duplicate', slug: company.slug },
      409
    );
    await owner.call('POST', `/companies/${company.id}/select`, {});
    const me = await companyCall('GET', '/auth/me');
    assert.equal(me.user.isOwner, true);
    assert.notEqual(me.user.id, sourceOwner.id);
    const bootstrap = await companyCall('GET', '/bootstrap');
    assert.deepEqual(bootstrap.menuItems, []);
    assert.deepEqual(bootstrap.customers, []);
    assert.deepEqual(bootstrap.tables, []);
  });

  await test('Failed company provisioning rolls back schema, registry and owner membership together', async () => {
    const before = await companyRows();
    const schemasBefore = (
      await rawPool.query(
        "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'company_%' ORDER BY nspname"
      )
    ).rows;
    await assert.rejects(
      provisionCompany(
        { name: 'Must roll back', slug: `rollback-${suffix}` },
        sourceOwner,
        {
          installTokens: async () => {
            throw new Error('Deliberate provisioning rollback test');
          },
        }
      ),
      /Deliberate provisioning rollback test/
    );
    assert.equal(await companyRows(), before);
    assert.deepEqual(
      (
        await rawPool.query(
          "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'company_%' ORDER BY nspname"
        )
      ).rows,
      schemasBefore
    );
  });

  await test('Concurrent company queries, rollback and missing schemas cannot fall through to the original restaurant', async () => {
    const originalName = (
      await rawPool.query('SELECT restaurant_name FROM public.settings')
    ).rows[0].restaurant_name;
    const results = await Promise.all(
      Array.from({ length: 24 }, (_, index) => {
        const selected = index % 2 ? company : original;
        return withCompany(selected, async () => {
          const row = (
            await pool.query(
              'SELECT current_schema() AS schema,restaurant_name AS name,pg_sleep(0.003) FROM settings'
            )
          ).rows[0];
          assert.equal(row.schema, selected.schemaName);
          assert.equal(row.name, index % 2 ? company.name : originalName);
          return row;
        });
      })
    );
    assert.equal(results.length, 24);
    await assert.rejects(
      scoped(() =>
        transaction(async (db) => {
          await db.query(
            "UPDATE settings SET restaurant_name='Uncommitted company name'"
          );
          throw new Error('Rollback isolation test');
        })
      ),
      /Rollback isolation test/
    );
    assert.equal(
      (await scoped(() => pool.query('SELECT restaurant_name FROM settings')))
        .rows[0].restaurant_name,
      company.name
    );
    await assert.rejects(
      withCompany(
        {
          ...company,
          schemaName: `company_${randomUUID().replaceAll('-', '')}`,
        },
        () => pool.query('SELECT * FROM customers')
      ),
      (error) => error.code === '42P01'
    );
    assert.equal(
      (await rawPool.query('SELECT current_schema() AS schema')).rows[0].schema,
      'public'
    );
  });

  await test('Company menus, orders and foreign keys reject records from other companies', async () => {
    category = await companyCall(
      'POST',
      '/categories',
      { name: 'Fresh juices', color: '#008800' },
      201
    );
    item = await companyCall(
      'POST',
      '/menu-items',
      {
        categoryId: category.id,
        name: 'Mango juice',
        description: '',
        priceCents: 10000,
        isVeg: true,
        available: true,
        emoji: '🥭',
        recipe: [],
      },
      201
    );
    const mainMenu = await mainCall('GET', '/menu-items');
    assert.ok(!mainMenu.some((value) => value.id === item.id));
    assert.ok(mainMenu.length);
    await companyCall(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: [{ menuItemId: mainMenu[0].id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
      409
    );
    order = await companyCall(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: [{ menuItemId: item.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
      201
    );
    await mainCall('GET', `/orders/${order.id}`, undefined, 404);
    await assert.rejects(
      scoped(() =>
        pool.query(
          'INSERT INTO dining_tables(name,seats,assigned_to) VALUES($1,2,$2)',
          ['Cross-company actor must fail', sourceOwner.id]
        )
      ),
      (error) => error.code === '23503'
    );
    const publicCount = Number(
      (await rawPool.query('SELECT count(*) AS count FROM public.orders'))
        .rows[0].count
    );
    assert.equal(publicCount, publicOrdersBefore);
  });

  await test('Guest and printer tokens resolve their own company and ignore another company header', async () => {
    guestLink = await companyCall(
      'POST',
      '/guest-links',
      { name: 'Juice kiosk', kind: 'kiosk' },
      201
    );
    const token = guestLink.path.split('/').at(-1);
    const response = await fetch(`${baseUrl}/api/guest/${token}`, {
      headers: { 'X-Company-Id': original.id },
    });
    assert.equal(response.status, 200);
    const menu = await response.json();
    assert.equal(menu.restaurant.name, company.name);
    assert.deepEqual(
      menu.items.map((value) => value.id),
      [item.id]
    );
    agent = await companyCall(
      'POST',
      '/printing/agents',
      { name: 'Isolated test printer' },
      201
    );
    await companyCall(
      'POST',
      '/printing/jobs',
      {
        kind: 'kot',
        sourceId: order.kotTickets[0].id,
        requestKey: randomUUID(),
      },
      201
    );
    const machine = async (path, body) => {
      const result = await fetch(`${baseUrl}/api/print-agent${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${agent.token}`,
          'Content-Type': 'application/json',
          'X-Company-Id': original.id,
        },
        body: JSON.stringify(body),
      });
      const data = await result.json();
      assert.equal(result.status, 200, data.error?.message);
      return data;
    };
    const { job } = await machine('/claim', {
      instanceId: randomUUID(),
      printerKeys: ['kot'],
    });
    assert.ok(job);
    const stored = (
      await scoped(() =>
        pool.query('SELECT source_id FROM print_jobs WHERE id=$1', [job.id])
      )
    ).rows[0];
    assert.equal(stored.source_id, order.kotTickets[0].id);
    assert.match(job.html, /Mango juice/);
    await machine(`/jobs/${job.id}/start`, { leaseToken: job.leaseToken });
    await machine(`/jobs/${job.id}/result`, {
      leaseToken: job.leaseToken,
      status: 'sent',
    });
    const rotated = await companyCall(
      'POST',
      `/guest-links/${guestLink.id}/rotate`,
      {}
    );
    assert.equal((await fetch(`${baseUrl}/api/guest/${token}`)).status, 404);
    guestLink = rotated;
  });

  await test('A company administrator cannot become a global owner by granting every local permission', async () => {
    const password = `Company-staff-${randomUUID()}`;
    const email = `company-admin-${suffix}@example.test`;
    const staff = await companyCall(
      'POST',
      '/staff',
      { name: 'Company administrator', email, password, role: 'admin' },
      201
    );
    outsider = new BrowserSession();
    await outsider.call('GET', '/auth/csrf');
    const auth = await outsider.call('POST', '/auth/login', {
      email,
      password,
      companySlug: company.slug,
    });
    assert.equal(auth.user.isOwner, false);
    assert.equal(auth.user.id, staff.id);
    const options = { headers: { 'X-Company-Id': company.id } };
    // Express accepts case-insensitive routes and trailing slashes. Tenant
    // resolution must normalize those forms before selecting the login schema.
    const normalizedLogin = new BrowserSession();
    await normalizedLogin.call('GET', '/auth/csrf');
    const normalizedAuth = await normalizedLogin.call('POST', '/AUTH/LOGIN/', {
      email,
      password,
      companySlug: `  ${company.slug.toUpperCase()}  `,
    });
    assert.equal(normalizedAuth.user.id, staff.id);
    assert.equal(normalizedAuth.user.company.id, company.id);
    assert.equal(normalizedAuth.user.isOwner, false);
    const normalizedMe = await normalizedLogin.call('GET', '/AUTH/ME/');
    assert.equal(normalizedMe.user.company.id, company.id);
    const normalizedBootstrap = await normalizedLogin.call(
      'GET',
      '/bootstrap',
      undefined,
      200,
      options
    );
    assert.deepEqual(
      normalizedBootstrap.menuItems.map((value) => value.id),
      [item.id]
    );
    await normalizedLogin.call('GET', '/companies', undefined, 403, options);
    await normalizedLogin.call('GET', '/bootstrap', undefined, 409, {
      headers: { 'X-Company-Id': original.id },
    });
    const ownerMembership = (
      await rawPool.query(
        'SELECT local_user_id FROM tavomint_control.owner_memberships WHERE owner_user_id=$1 AND company_id=$2',
        [sourceOwner.id, company.id]
      )
    ).rows[0];
    await outsider.call(
      'PUT',
      `/staff/${ownerMembership.local_user_id}`,
      { name: 'Must not disable owner', role: 'cashier', active: false },
      403,
      options
    );
    await outsider.call('GET', '/companies', undefined, 403, options);
    await outsider.call('GET', '/companies/overview', undefined, 403, options);
    await outsider.call(
      'POST',
      `/companies/${original.id}/select`,
      {},
      403,
      options
    );
    await outsider.call('GET', '/bootstrap', undefined, [401, 403, 409], {
      headers: { 'X-Company-Id': original.id },
    });
  });

  await test('Owner dashboard combines company sales without mixing individual company data', async () => {
    const localOwner = (
      await scoped(() =>
        pool.query(
          `SELECT u.id FROM users u JOIN tavomint_control.owner_memberships m
           ON m.local_user_id=u.id WHERE m.company_id=$1 AND m.owner_user_id=$2`,
          [company.id, sourceOwner.id]
        )
      )
    ).rows[0].id;
    await scoped(() =>
      pool.query(
        `INSERT INTO orders(type,status,payment_status,subtotal_cents,tax_cents,total_cents,tax_rate_bps,created_by,idempotency_key,request_hash,settled_at)
         VALUES('takeaway','completed','paid',10000,500,10500,500,$1,$2,$3,now())`,
        [localOwner, randomUUID(), randomUUID()]
      )
    );
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const report = await mainCall(
      'GET',
      `/companies/overview?from=${today}&to=${today}`
    );
    const juice = report.companies.find(
      (value) => value.company.id === company.id
    );
    assert.equal(juice.paidBills, 1);
    assert.equal(juice.paidSalesCents, 10500);
    assert.equal(juice.netSalesCents, 10500);
    assert.equal(juice.activeOrders, 1);
    assert.equal(
      report.totals.paidSalesCents,
      report.companies.reduce((sum, value) => sum + value.paidSalesCents, 0)
    );
    assert.equal(report.timeZone, 'Asia/Kolkata');
    await mainCall('GET', '/companies/overview?from=invalid', undefined, 400);
  });

  await test('New primary-company administrators receive distinct owner membership and lose cross-company access on revocation', async () => {
    const email = `new-owner-${suffix}@example.test`;
    const password = `Owner-${randomUUID()}`;
    const staff = await mainCall(
      'POST',
      '/staff',
      { name: 'Second business owner', email, password, role: 'admin' },
      201
    );
    const secondOwner = new BrowserSession();
    await secondOwner.login(email, password);
    await secondOwner.call('POST', `/companies/${company.id}/select`, {});
    const me = await secondOwner.call('GET', '/auth/me', undefined, 200, {
      headers: { 'X-Company-Id': company.id },
    });
    assert.equal(me.user.isOwner, true);
    assert.notEqual(me.user.id, staff.id);
    await mainCall('PUT', `/staff/${staff.id}`, {
      name: 'Former business owner',
      role: 'cashier',
      active: true,
    });
    await secondOwner.call('GET', '/auth/me', undefined, 401, {
      headers: { 'X-Company-Id': company.id },
    });
    await companyCall('GET', '/bootstrap');
  });

  await test('Company data reset clears only that company and preserves the original restaurant and other sessions', async () => {
    const publicSnapshot = (
      await rawPool.query(
        `SELECT
          (SELECT count(*)::integer FROM public.orders) AS orders,
          (SELECT count(*)::integer FROM public.menu_items) AS menu,
          (SELECT count(*)::integer FROM public.customers) AS customers`
      )
    ).rows[0];
    const preview = await companyCall('GET', '/data-reset/preview');
    await companyCall('POST', '/data-reset', {
      requestId: preview.requestId,
      reviewToken: preview.reviewToken,
      confirmation: 'DELETE ALL DATA',
      currentPassword: credentials.password,
    });
    assert.equal(
      Number(
        (await scoped(() => pool.query('SELECT count(*) FROM orders'))).rows[0]
          .count
      ),
      0
    );
    assert.equal(
      Number(
        (await scoped(() => pool.query('SELECT count(*) FROM menu_items')))
          .rows[0].count
      ),
      1
    );
    assert.deepEqual(
      (
        await rawPool.query(
          `SELECT
            (SELECT count(*)::integer FROM public.orders) AS orders,
            (SELECT count(*)::integer FROM public.menu_items) AS menu,
            (SELECT count(*)::integer FROM public.customers) AS customers`
        )
      ).rows[0],
      publicSnapshot
    );
    await mainCall('GET', '/bootstrap');
    const token = guestLink.path.split('/').at(-1);
    assert.equal((await fetch(`${baseUrl}/api/guest/${token}`)).status, 404);
    assert.equal(
      Number(
        (
          await rawPool.query(
            "SELECT count(*) AS count FROM tavomint_control.public_tokens WHERE company_id=$1 AND kind='guest'",
            [company.id]
          )
        ).rows[0].count
      ),
      0
    );
  });

  await test('Future releases migrate every company and a tenant failure rolls back the complete release', async () => {
    const { loadMigrationManifest } =
      await import('../db/migration-manifest.js');
    const { migrate } = await import('../db/migrate.js');
    const { checkAllCompanySchemas, validateCompanySchema } =
      await import('../db/schema-state.js');
    const manifest = await loadMigrationManifest();
    const next =
      Math.max(...manifest.map((entry) => Number(entry.name.slice(0, 3)))) + 1;
    const probe = `company_migration_probe_${suffix}`;
    const failedProbe = `company_migration_failed_${suffix}`;
    const successSql = `CREATE TABLE ${probe}(id integer PRIMARY KEY)`;
    const failureSql = `CREATE TABLE ${failedProbe}(id integer PRIMARY KEY); DO $probe$ BEGIN IF current_schema()<>'public' THEN RAISE EXCEPTION 'Deliberate tenant migration failure'; END IF; END $probe$;`;
    const entry = (version, label, sql) => ({
      name: `${String(version).padStart(3, '0')}_${label}.sql`,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
    const success = entry(next, 'integration_company_probe', successSql);
    const failure = entry(next + 1, 'integration_company_failure', failureSql);
    const schemas = (
      await rawPool.query(
        'SELECT schema_name FROM tavomint_control.companies WHERE active ORDER BY schema_name'
      )
    ).rows.map((row) => validateCompanySchema(row.schema_name));
    assert.ok(
      schemas.includes('public') && schemas.includes(company.schemaName)
    );
    try {
      const upgraded = [...manifest, success];
      const result = await migrate({
        database: rawPool,
        manifest: upgraded,
        log: () => {},
      });
      assert.equal(result.companyCount, schemas.length);
      assert.equal(
        (await checkAllCompanySchemas(rawPool, upgraded)).companyCount,
        schemas.length
      );
      for (const schema of schemas) {
        assert.ok(
          (
            await rawPool.query('SELECT to_regclass($1) AS relation', [
              `${schema}.${probe}`,
            ])
          ).rows[0].relation
        );
        assert.equal(
          (
            await rawPool.query(
              `SELECT checksum FROM ${schema}.schema_migrations WHERE name=$1`,
              [success.name]
            )
          ).rows[0].checksum,
          success.checksum
        );
      }
      const logs = [];
      await assert.rejects(
        migrate({
          database: rawPool,
          manifest: [...upgraded, failure],
          log: (value) => logs.push(value),
        }),
        /Deliberate tenant migration failure/
      );
      assert.deepEqual(logs, []);
      for (const schema of schemas) {
        assert.equal(
          (
            await rawPool.query('SELECT to_regclass($1) AS relation', [
              `${schema}.${failedProbe}`,
            ])
          ).rows[0].relation,
          null
        );
        assert.equal(
          (
            await rawPool.query(
              `SELECT count(*)::integer AS count FROM ${schema}.schema_migrations WHERE name=$1`,
              [failure.name]
            )
          ).rows[0].count,
          0
        );
      }
      assert.equal(
        (await checkAllCompanySchemas(rawPool, upgraded)).ready,
        true
      );
    } finally {
      // Restore the disposable DB's real release before later API coverage.
      const cleanup = await rawPool.connect();
      try {
        await cleanup.query('BEGIN');
        for (const schema of schemas) {
          await cleanup.query(`DROP TABLE IF EXISTS ${schema}.${probe}`);
          await cleanup.query(`DROP TABLE IF EXISTS ${schema}.${failedProbe}`);
          await cleanup.query(
            `DELETE FROM ${schema}.schema_migrations WHERE name=ANY($1::text[])`,
            [[success.name, failure.name]]
          );
        }
        await cleanup.query('COMMIT');
      } catch (error) {
        await cleanup.query('ROLLBACK');
        throw error;
      } finally {
        cleanup.release();
      }
    }
    assert.equal((await checkAllCompanySchemas(rawPool, manifest)).ready, true);
  });
}
