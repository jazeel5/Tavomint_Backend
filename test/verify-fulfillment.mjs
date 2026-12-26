import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Run only from the harness's disposable database; never a restaurant database.
export async function verifyFulfillment({
  test,
  admin,
  kitchen,
  cashier,
  menu,
  appPool,
}) {
  assert.match(
    (await appPool.query('SELECT current_database() AS name')).rows[0].name,
    /^poss_test_/
  );
  const marker = 'Fulfillment regression ' + randomUUID();
  let driver, secondDriver, dish, secondDish, delivery, splitSource;
  const current = (order) => admin.call('GET', `/orders/${order.id}`);
  const change = (order, input, session = admin, expected = 200) =>
    session.call(
      'PATCH',
      `/fulfillment/orders/${order.id}`,
      { expectedRevision: order.fulfillmentRevision, ...input },
      expected
    );
  const make = (
    type = 'takeaway',
    items = [{ menuItemId: dish.id, quantity: 1 }],
    extra = {}
  ) =>
    admin.call(
      'POST',
      '/orders',
      { type, items, notes: marker, idempotencyKey: randomUUID(), ...extra },
      201
    );
  const ready = async (order) => {
    order = await current(order);
    if (order.fulfillmentStatus === 'new')
      order = await change(order, { status: 'preparing' });
    if (order.fulfillmentStatus === 'preparing')
      order = await change(order, { status: 'ready' });
    return order;
  };
  const live = () =>
    admin.call(
      'GET',
      `/fulfillment/orders?search=${encodeURIComponent(marker)}`
    );

  await test('Fulfillment migration distinguishes inferred history from recent paid kitchen work without fabricated completion times', async () => {
    const db = await appPool.connect();
    try {
      await db.query('BEGIN');
      const schema = 'fulfillment_fixture_' + randomUUID().replaceAll('-', '');
      await db.query(`CREATE SCHEMA ${schema}`);
      await db.query(`SET LOCAL search_path TO ${schema},public`);
      await db.query(`CREATE TABLE employees(id uuid PRIMARY KEY);
        CREATE TABLE orders(id uuid PRIMARY KEY,type text,status text,payment_status text,pickup_collected_at timestamptz,created_at timestamptz,updated_at timestamptz);
        CREATE TABLE order_items(id uuid PRIMARY KEY,order_id uuid,voided_at timestamptz);
        CREATE TABLE kot_tickets(id uuid PRIMARY KEY,status text,updated_at timestamptz);
        CREATE TABLE kot_items(order_item_id uuid,ticket_id uuid);`);
      const cases = [
        {
          id: randomUUID(),
          state: 'collected',
          old: true,
          status: 'completed',
          payment: 'paid',
          kot: 'open',
        },
        {
          id: randomUUID(),
          state: 'new',
          old: false,
          status: 'completed',
          payment: 'paid',
          kot: 'open',
        },
        {
          id: randomUUID(),
          state: 'preparing',
          old: false,
          status: 'completed',
          payment: 'paid',
          kot: 'preparing',
        },
        {
          id: randomUUID(),
          state: 'ready',
          old: false,
          status: 'completed',
          payment: 'paid',
          kot: 'ready',
        },
        {
          id: randomUUID(),
          state: 'new',
          old: true,
          status: 'open',
          payment: 'unpaid',
          kot: 'open',
        },
        {
          id: randomUUID(),
          state: 'cancelled',
          old: false,
          status: 'completed',
          payment: 'refunded',
          kot: 'preparing',
        },
        {
          id: randomUUID(),
          state: 'collected',
          old: true,
          status: 'completed',
          payment: 'refunded',
          kot: 'ready',
          collected: true,
        },
      ];
      for (const entry of cases) {
        const time = new Date(
          Date.now() - (entry.old ? 72 : 1) * 3600000
        ).toISOString();
        const line = randomUUID(),
          ticket = randomUUID();
        await db.query(
          "INSERT INTO orders VALUES($1,'takeaway',$2,$3,$5,$4,$4)",
          [
            entry.id,
            entry.status,
            entry.payment,
            time,
            entry.collected ? time : null,
          ]
        );
        entry.completedAt = entry.collected ? time : null;
        await db.query('INSERT INTO order_items VALUES($1,$2,NULL)', [
          line,
          entry.id,
        ]);
        await db.query('INSERT INTO kot_tickets VALUES($1,$2,$3)', [
          ticket,
          entry.kot,
          time,
        ]);
        await db.query('INSERT INTO kot_items VALUES($1,$2)', [line, ticket]);
      }
      await db.query(
        await readFile(
          new URL(
            '../db/migrations/020_order_fulfillment.sql',
            import.meta.url
          ),
          'utf8'
        )
      );
      for (const entry of cases) {
        const row = (
          await db.query(
            'SELECT fulfillment_status,fulfillment_imported,fulfillment_completed_at,preparing_started_at FROM orders WHERE id=$1',
            [entry.id]
          )
        ).rows[0];
        assert.equal(row.fulfillment_status, entry.state);
        assert.equal(row.fulfillment_imported, true);
        assert.equal(
          row.fulfillment_completed_at?.toISOString() || null,
          entry.completedAt
        );
        assert.equal(row.preparing_started_at, null);
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });

  await test('Delivery staff are safe no-login employee profiles with role checks, retry protection and no payroll data', async () => {
    const input = {
      name: 'Fulfillment delivery one',
      phone: '+91 90000 00711',
      idempotencyKey: randomUUID(),
    };
    driver = await admin.call('POST', '/fulfillment/staff', input, 201);
    assert.equal(driver.linkedUserId, null);
    assert.equal(driver.jobTitle, 'Delivery');
    assert.equal(
      (await admin.call('POST', '/fulfillment/staff', input)).id,
      driver.id
    );
    await admin.call(
      'POST',
      '/fulfillment/staff',
      { ...input, name: 'Changed retry' },
      409
    );
    for (const session of [kitchen, cashier])
      await session.call(
        'POST',
        '/fulfillment/staff',
        { ...input, idempotencyKey: randomUUID() },
        403
      );
    secondDriver = await admin.call(
      'POST',
      '/fulfillment/staff',
      {
        name: 'Fulfillment delivery two',
        phone: '',
        idempotencyKey: randomUUID(),
      },
      201
    );
    const staff = await kitchen.call('GET', '/fulfillment/staff');
    assert.ok(staff.items.some((row) => row.id === driver.id));
    for (const row of staff.items)
      assert.deepEqual(
        Object.keys(row).sort(),
        ['active', 'id', 'jobTitle', 'linkedUserId', 'name', 'phone'].sort()
      );
    const employee = (
      await appPool.query(
        'SELECT linked_user_id,monthly_salary_cents FROM employees WHERE id=$1',
        [driver.id]
      )
    ).rows[0];
    assert.equal(employee.linked_user_id, null);
    assert.equal(employee.monthly_salary_cents, 0);
    const station = await admin.call(
      'POST',
      '/kitchens',
      {
        name: 'Fulfillment second station',
        printerKey: 'fulfillment_' + randomUUID().slice(0, 8),
      },
      201
    );
    const base = {
      categoryId: menu.categoryId,
      description: 'Fulfillment fixture',
      priceCents: 10000,
      isVeg: true,
      available: true,
      emoji: '🍲',
      recipe: [],
    };
    dish = await admin.call(
      'POST',
      '/menu-items',
      { ...base, name: 'Fulfillment main dish' },
      201
    );
    secondDish = await admin.call(
      'POST',
      '/menu-items',
      { ...base, name: 'Fulfillment side dish', kitchenId: station.id },
      201
    );
  });

  await test('Paid orders remain live until all kitchen batches finish and delivery completes', async () => {
    delivery = await make('delivery', [
      { menuItemId: dish.id, quantity: 1 },
      { menuItemId: secondDish.id, quantity: 1 },
    ]);
    assert.equal(delivery.fulfillmentStatus, 'new');
    assert.equal(delivery.fulfillmentImported, false);
    assert.equal(delivery.kotTickets.length, 2);
    for (const path of ['/orders/history', '/fulfillment/orders']) {
      const found = await admin.call(
        'GET',
        `${path}?search=%23${delivery.number}`
      );
      assert.deepEqual(
        found.items.map((item) => item.id),
        [delivery.id]
      );
    }
    await change(delivery, { status: 'out_for_delivery' }, admin, 409);
    await change(delivery, { deliveryEmployeeId: driver.id }, kitchen, 403);
    delivery = await change(delivery, { deliveryEmployeeId: driver.id });
    const stale = delivery.fulfillmentRevision - 1;
    await admin.call(
      'PATCH',
      `/fulfillment/orders/${delivery.id}`,
      { expectedRevision: stale, deliveryEmployeeId: secondDriver.id },
      409
    );
    delivery = await admin.call('POST', `/orders/${delivery.id}/pay`, {
      payments: [{ method: 'upi', amountCents: delivery.totalCents }],
    });
    assert.equal(delivery.status, 'completed');
    assert.equal(delivery.fulfillmentStatus, 'new');
    assert.ok(
      (await live()).items.some(
        (row) => row.id === delivery.id && row.paymentStatus === 'paid'
      )
    );
    for (const status of ['preparing', 'ready'])
      await kitchen.call('PATCH', `/kots/${delivery.kotTickets[0].id}/status`, {
        status,
      });
    delivery = await current(delivery);
    assert.equal(delivery.fulfillmentStatus, 'preparing');
    assert.ok(delivery.preparingStartedAt);
    assert.equal(delivery.readyAt, null);
    await change(delivery, { status: 'out_for_delivery' }, admin, 409);
    for (const status of ['preparing', 'ready'])
      await kitchen.call('PATCH', `/kots/${delivery.kotTickets[1].id}/status`, {
        status,
      });
    delivery = await current(delivery);
    assert.equal(delivery.fulfillmentStatus, 'ready');
    assert.ok(delivery.readyAt);
    delivery = await change(delivery, { status: 'out_for_delivery' });
    assert.ok(delivery.outForDeliveryAt);
    await change(
      delivery,
      { status: 'delivered', deliveryEmployeeId: null },
      admin,
      409
    );
    delivery = await change(delivery, { status: 'delivered' });
    assert.equal(delivery.deliveryEmployeeId, driver.id);
    assert.ok(delivery.fulfillmentCompletedAt);
    assert.equal(
      (await live()).items.some((row) => row.id === delivery.id),
      false
    );
    await change(delivery, { status: 'ready' }, admin, 409);
    const events = await admin.call('GET', `/orders/${delivery.id}/activity`);
    assert.ok(
      events.some((event) => event.action === 'fulfillment.delivery_assigned')
    );
    assert.ok(
      events.some(
        (event) =>
          event.action === 'fulfillment.status_changed' &&
          event.details.to === 'delivered'
      )
    );
  });

  await test('Delivery assignment requires an active employee and optimistic revisions serialize competing dispatch changes', async () => {
    let order = await ready(await make('delivery'));
    await change(order, { status: 'out_for_delivery' }, admin, 409);
    await appPool.query('UPDATE employees SET active=false WHERE id=$1', [
      secondDriver.id,
    ]);
    await change(order, { deliveryEmployeeId: secondDriver.id }, admin, 409);
    assert.equal(
      (await admin.call('GET', '/fulfillment/staff')).items.some(
        (row) => row.id === secondDriver.id
      ),
      false
    );
    assert.ok(
      (
        await admin.call('GET', '/fulfillment/staff?includeInactive=1')
      ).items.some((row) => row.id === secondDriver.id)
    );
    await appPool.query('UPDATE employees SET active=true WHERE id=$1', [
      secondDriver.id,
    ]);
    const results = await Promise.all(
      [driver, secondDriver].map((person) =>
        change(order, { deliveryEmployeeId: person.id }, admin, [200, 409])
      )
    );
    assert.equal(results.filter((result) => result.id === order.id).length, 1);
    order = await current(order);
    assert.equal(
      order.fulfillmentRevision,
      results.find((result) => result.id === order.id).fulfillmentRevision
    );
    order = await change(order, { status: 'out_for_delivery' });
    await change(order, { deliveryEmployeeId: null }, admin, 409);
    await admin.call(
      'POST',
      `/orders/${order.id}/cancel`,
      { reason: 'Cannot restock a dispatched meal' },
      409
    );
    order = await change(order, { status: 'delivered' });
    assert.equal(order.paymentStatus, 'unpaid');
    await admin.call('POST', `/orders/${order.id}/pay`, {
      payments: [{ method: 'cash', amountCents: order.totalCents }],
    });
  });

  await test('Unpaid takeaway collection and dine-in service stay independent of payment and block later food edits', async () => {
    let order = await ready(await make());
    await admin.call('POST', `/pickup-tokens/${order.id}/collect`, {});
    await admin.call('POST', `/pickup-tokens/${order.id}/collect`, {});
    order = await current(order);
    assert.equal(order.fulfillmentStatus, 'collected');
    assert.equal(order.paymentStatus, 'unpaid');
    assert.equal(
      (await kitchen.call('GET', '/kots?status=active')).some((ticket) =>
        order.kotTickets.some((own) => own.id === ticket.id)
      ),
      false
    );
    await admin.call(
      'POST',
      `/orders/${order.id}/items`,
      {
        items: [{ menuItemId: dish.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
      409
    );
    await admin.call(
      'PATCH',
      `/orders/${order.id}/metadata`,
      { notes: 'Too late to change food destination' },
      409
    );
    await admin.call(
      'POST',
      `/orders/${order.id}/cancel`,
      { reason: 'Handed-over food must not be restored' },
      409
    );
    await admin.call('POST', `/orders/${order.id}/pay`, {
      payments: [{ method: 'cash', amountCents: order.totalCents }],
    });
    const table = await admin.call(
      'POST',
      '/tables',
      {
        name: 'Fulfillment service table',
        area: 'Fulfillment tests',
        seats: 2,
      },
      201
    );
    let seated = await ready(
      await make('dine_in', undefined, { tableId: table.id })
    );
    seated = await change(seated, { status: 'served' });
    assert.equal(seated.paymentStatus, 'unpaid');
    await admin.call('POST', `/orders/${seated.id}/pay`, {
      payments: [{ method: 'card', amountCents: seated.totalCents }],
    });
  });

  await test('Same-phase kitchen changes and destination edits invalidate stale board actions; handed-over credit cannot restore stock', async () => {
    let order = await make('delivery');
    order = await change(order, { status: 'preparing' });
    const stale = order;
    order = await admin.call('POST', `/orders/${order.id}/items`, {
      items: [{ menuItemId: dish.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    });
    assert.equal(order.fulfillmentStatus, 'preparing');
    assert.ok(order.fulfillmentRevision > stale.fulfillmentRevision);
    await change(stale, { status: 'ready' }, admin, 409);
    order = await ready(order);
    const readyBeforeEdit = order;
    order = await admin.call('PATCH', `/orders/${order.id}/metadata`, {
      notes: marker + ' corrected delivery instructions',
    });
    assert.ok(order.fulfillmentRevision > readyBeforeEdit.fulfillmentRevision);
    await change(
      readyBeforeEdit,
      { status: 'out_for_delivery', deliveryEmployeeId: driver.id },
      admin,
      409
    );
    const customer = await admin.call(
      'POST',
      '/customers',
      { name: 'Fulfillment credit guest', phone: '9000000712' },
      201
    );
    order = await admin.call('PATCH', `/orders/${order.id}/metadata`, {
      customerId: customer.id,
    });
    order = await admin.call('POST', `/orders/${order.id}/account`, {
      idempotencyKey: randomUUID(),
      notes: 'Delivery paid later',
    });
    order = await change(order, {
      status: 'out_for_delivery',
      deliveryEmployeeId: driver.id,
    });
    order = await change(order, { status: 'delivered' });
    await admin.call(
      'POST',
      `/orders/${order.id}/account/void`,
      {
        idempotencyKey: randomUUID(),
        reason: 'Must not restore handed-over food',
      },
      409
    );
    const unchanged = await current(order);
    assert.equal(unchanged.fulfillmentStatus, 'delivered');
    assert.equal(unchanged.accountBill.status, 'open');
  });

  await test('Appends, split bills and merges follow current kitchen ownership and preserve delivery snapshots', async () => {
    let order = await ready(
      await make('delivery', [
        { menuItemId: dish.id, quantity: 1, notes: 'Split one' },
        { menuItemId: dish.id, quantity: 1, notes: 'Split two' },
      ])
    );
    order = await change(order, { deliveryEmployeeId: driver.id });
    const preparedAt = order.preparingStartedAt;
    order = await admin.call('POST', `/orders/${order.id}/items`, {
      items: [{ menuItemId: dish.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    });
    assert.equal(order.fulfillmentStatus, 'preparing');
    assert.equal(order.readyAt, null);
    assert.equal(order.preparingStartedAt, preparedAt);
    const result = await admin.call('POST', `/orders/${order.id}/split`, {
      itemIds: [order.items[0].id],
      reason: 'Separate delivery payment',
      idempotencyKey: randomUUID(),
    });
    splitSource = result.source;
    assert.equal(result.split.deliveryEmployeeId, driver.id);
    // Both original lines belonged to one batch; the kitchen advances it once.
    const shared = result.split.kotTickets.find((ticket) =>
      ticket.items.some((item) => item.billId === result.source.id)
    );
    assert.ok(shared);
    for (const ticket of splitSource.kotTickets) {
      if (ticket.status === 'open')
        await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
          status: 'preparing',
        });
      if (ticket.status !== 'ready')
        await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
          status: 'ready',
        });
    }
    const merged = await admin.call('POST', `/orders/${splitSource.id}/merge`, {
      sourceOrderIds: [result.split.id],
      reason: 'One courier and bill',
      idempotencyKey: randomUUID(),
    });
    assert.equal(merged.target.fulfillmentStatus, 'ready');
    assert.equal(merged.merged[0].fulfillmentStatus, 'cancelled');
    assert.equal(merged.target.deliveryEmployeeId, driver.id);
    assert.equal(
      (await live()).items.some((row) => row.id === result.split.id),
      false
    );
    const unprepared = await make('takeaway', [
      { menuItemId: dish.id, quantity: 1, notes: 'Shared one' },
      { menuItemId: dish.id, quantity: 1, notes: 'Shared two' },
    ]);
    const sharedBills = await admin.call(
      'POST',
      `/orders/${unprepared.id}/split`,
      {
        itemIds: [unprepared.items[0].id],
        reason: 'Shared kitchen batch',
        idempotencyKey: randomUUID(),
      }
    );
    await change(sharedBills.split, { status: 'preparing' }, admin, 409);
    await kitchen.call('PATCH', `/kots/${unprepared.kotTickets[0].id}/status`, {
      status: 'preparing',
    });
    assert.equal(
      (await current(sharedBills.source)).fulfillmentStatus,
      'preparing'
    );
    assert.equal(
      (await current(sharedBills.split)).fulfillmentStatus,
      'preparing'
    );
  });

  await test('Cancelled and refunded orders leave the live board; history reports count filtered values without treating them as revenue', async () => {
    let cancelled = await make();
    cancelled = await admin.call('POST', `/orders/${cancelled.id}/cancel`, {
      reason: 'Guest cancelled before cooking',
    });
    assert.equal(cancelled.fulfillmentStatus, 'cancelled');
    let refunded = await make('delivery');
    refunded = await admin.call('POST', `/orders/${refunded.id}/pay`, {
      payments: [{ method: 'upi', amountCents: refunded.totalCents }],
    });
    refunded = await admin.call('POST', `/orders/${refunded.id}/refund`, {
      reason: 'Refunded before preparation',
    });
    assert.equal(refunded.fulfillmentStatus, 'cancelled');
    const deliveredAt = delivery.fulfillmentCompletedAt;
    delivery = await admin.call('POST', `/orders/${delivery.id}/refund`, {
      reason: 'Financial correction after actual delivery',
    });
    assert.equal(delivery.fulfillmentStatus, 'delivered');
    assert.equal(delivery.fulfillmentCompletedAt, deliveredAt);
    assert.equal(delivery.paymentStatus, 'refunded');
    await change(refunded, { status: 'preparing' }, admin, 409);
    const report = await admin.call(
      'GET',
      `/fulfillment/orders?view=history&search=${encodeURIComponent(marker)}&pageSize=2`
    );
    assert.equal(report.items.length, 2);
    assert.ok(report.total > 2);
    assert.equal(report.summary.totalOrders, report.total);
    assert.equal(
      Object.values(report.summary.byStatus).reduce(
        (sum, value) => sum + value,
        0
      ),
      report.total
    );
    assert.ok(report.summary.byStatus.delivered >= 2);
    assert.ok(report.summary.byStatus.cancelled >= 3);
    const staff = report.summary.byDeliveryStaff.find(
      (row) => row.employeeId === driver.id
    );
    assert.ok(staff);
    assert.ok(staff.assigned >= 1);
    assert.ok(staff.delivered >= 1);
    const second = await admin.call(
      'GET',
      `/fulfillment/orders?view=history&search=${encodeURIComponent(marker)}&pageSize=2&page=2`
    );
    assert.equal(
      report.items.some((item) =>
        second.items.some((other) => other.id === item.id)
      ),
      false
    );
    const filter = await admin.call(
      'GET',
      `/fulfillment/orders?view=history&deliveryEmployeeId=${driver.id}&status=delivered`
    );
    assert.ok(filter.items.some((item) => item.id === delivery.id));
    for (const item of filter.items) {
      assert.equal(item.deliveryEmployeeId, driver.id);
      assert.equal(item.fulfillmentStatus, 'delivered');
    }
    for (const query of [
      'from=2026-02-30',
      'pageSize=101',
      'from=0000-01-01',
      'search=%00',
    ])
      await admin.call('GET', `/fulfillment/orders?${query}`, undefined, 400);
    const summary = await kitchen.call('GET', '/service-summary');
    const actual = (
      await appPool.query(
        "SELECT count(*)::integer AS count FROM orders WHERE fulfillment_status IN ('new','preparing','ready','out_for_delivery') AND status NOT IN ('cancelled','merged') AND payment_status<>'refunded'"
      )
    ).rows[0].count;
    assert.equal(summary.liveOrders, actual);
  });
}
