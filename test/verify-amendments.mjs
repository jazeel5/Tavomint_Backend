import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';

export async function verifyAmendments({
  test,
  admin,
  kitchen,
  menu,
  appPool,
  BrowserSession,
}) {
  const ingredient = await admin.call(
    'POST',
    '/inventory',
    {
      name: 'Amendment ingredients',
      unit: 'kg',
      quantity: 100,
      lowStockThreshold: 0,
      costCents: 1000,
    },
    201
  );
  const meal = await admin.call(
    'POST',
    '/menu-items',
    {
      categoryId: menu.categoryId,
      name: 'Amendment meal',
      description: '',
      priceCents: 10000,
      isVeg: true,
      available: true,
      emoji: '🍚',
      recipe: [{ inventoryId: ingredient.id, quantity: 0.25 }],
    },
    201
  );
  const stock = async () =>
    Number(
      (
        await appPool.query('SELECT quantity FROM inventory WHERE id=$1', [
          ingredient.id,
        ])
      ).rows[0].quantity
    );
  const make = (count = 3, extra = {}) =>
    admin.call(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: Array.from({ length: count }, (_, i) => ({
          menuItemId: meal.id,
          quantity: 1,
          notes: `Line ${i + 1}`,
        })),
        idempotencyKey: randomUUID(),
        ...extra,
      },
      201
    );
  const input = (order, extra = {}) => ({
    idempotencyKey: randomUUID(),
    expectedUpdatedAt: order.updatedAt,
    ...extra,
  });
  const amend = (order, extra, expected = 200) =>
    admin.call(
      'POST',
      `/orders/${order.id}/amend-items`,
      input(order, extra),
      expected
    );
  let edited, original, firstInput, startingStock;
  await test('Item removal retains struck-through KOT evidence, recalculates totals and restores only selected stock', async () => {
    startingStock = await stock();
    original = await make();
    firstInput = input(original, {
      removals: [
        { itemId: original.items[0].id, restoreStock: true },
        { itemId: original.items[1].id, restoreStock: false },
      ],
      reason: 'One unprepared and one prepared item removed',
    });
    edited = await admin.call(
      'POST',
      `/orders/${original.id}/amend-items`,
      firstInput
    );
    assert.equal(edited.items.length, 1);
    assert.equal(edited.removedItems.length, 2);
    assert.equal(edited.subtotalCents, 10000);
    assert.equal(await stock(), startingStock - 0.5);
    assert.equal(
      edited.removedItems.find((row) => row.id === original.items[0].id)
        .stockRestored,
      true
    );
    assert.equal(
      edited.removedItems.find((row) => row.id === original.items[1].id)
        .stockRestored,
      false
    );
    assert.ok(
      edited.removedItems.every(
        (row) =>
          row.voidedAt &&
          row.voidedBy &&
          row.voidedByName &&
          row.voidReason === firstInput.reason
      )
    );
    assert.equal(edited.kotTickets[0].items.length, 3);
    assert.equal(
      edited.kotTickets[0].items.filter((row) => row.voidedAt).length,
      2
    );
    assert.ok(Date.parse(edited.updatedAt) > Date.parse(original.updatedAt));
    await assert.rejects(
      appPool.query(
        "UPDATE order_items SET void_reason='tampered' WHERE id=$1",
        [edited.removedItems[0].id]
      ),
      (error) => error.code === '23514'
    );
    await assert.rejects(
      appPool.query(
        'UPDATE order_items SET voided_at=now(),voided_by=$1,voided_by_name=$2 WHERE id=$3',
        [
          edited.removedItems[0].voidedBy,
          edited.removedItems[0].voidedByName,
          edited.items[0].id,
        ]
      ),
      (error) => error.code === '23514',
      'The database must reject incomplete removal metadata, including a null reason.'
    );
    const allocation = Number(
      (
        await appPool.query(
          'SELECT quantity FROM order_stock WHERE order_id=$1 AND inventory_id=$2',
          [edited.id, ingredient.id]
        )
      ).rows[0].quantity
    );
    assert.equal(
      allocation,
      0.25,
      'Waste is removed from cancellation allocations too.'
    );
  });
  await test('Amendment replay is exactly once, stale edits conflict and cancellation never restores removed stock twice', async () => {
    const before = await stock();
    const replay = await admin.call(
      'POST',
      `/orders/${original.id}/amend-items`,
      firstInput
    );
    assert.equal(replay.removedItems.length, 2);
    assert.equal(await stock(), before);
    await admin.call(
      'POST',
      `/orders/${original.id}/amend-items`,
      { ...firstInput, reason: 'Changed payload' },
      409
    );
    const stale = await admin.request(
      'POST',
      `/orders/${original.id}/amend-items`,
      input(original, { additions: [{ menuItemId: meal.id, quantity: 1 }] })
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'ORDER_CHANGED');
    await amend(
      edited,
      {
        removals: [{ itemId: edited.removedItems[0].id, restoreStock: true }],
        reason: 'Already removed',
      },
      409
    );
    await admin.call('POST', `/orders/${edited.id}/cancel`, {
      reason: 'Cancel the remaining active food',
    });
    assert.equal(
      await stock(),
      startingStock - 0.25,
      'The prepared removed line stays consumed.'
    );
    assert.equal(
      (await admin.call('GET', `/orders/${edited.id}`)).kotTickets[0].status,
      'cancelled'
    );
  });
  await test('Replacement and additions use server menu prices, immutable recipes and a new KOT', async () => {
    let order = await make(1);
    const old = order.items[0],
      oldKot = order.kotTickets[0].id,
      before = await stock();
    await admin.call('PUT', `/menu-items/${meal.id}`, {
      categoryId: meal.categoryId,
      name: meal.name,
      description: 'Updated recipe',
      priceCents: 12000,
      isVeg: true,
      available: true,
      emoji: '🍚',
      recipe: [{ inventoryId: ingredient.id, quantity: 0.5 }],
    });
    order = await amend(order, {
      removals: [{ itemId: old.id, restoreStock: true }],
      additions: [{ menuItemId: meal.id, quantity: 2, notes: 'Replacement' }],
      reason: 'Replace one serving with two',
    });
    assert.equal(order.items.length, 1);
    assert.equal(order.items[0].quantity, 2);
    assert.equal(order.items[0].unitPriceCents, 12000);
    assert.equal(order.removedItems[0].unitPriceCents, 10000);
    assert.equal(await stock(), before + 0.25 - 1);
    assert.equal(order.kotTickets.length, 2);
    assert.equal(
      order.kotTickets.find((row) => row.id === oldKot).status,
      'cancelled'
    );
    assert.equal(
      order.kotTickets.find((row) => row.id !== oldKot).items[0].quantity,
      2
    );
    await amend(
      order,
      {
        removals: [{ itemId: order.items[0].id, restoreStock: true }],
        reason: 'Remove all',
      },
      400
    );
    await admin.call('PATCH', `/orders/${order.id}/discount`, {
      discountCents: 1000,
      reason: 'Retained items only',
    });
    order = await admin.call('GET', `/orders/${order.id}`);
    assert.equal(order.subtotalCents, 24000);
    assert.equal(order.discountCents, 1000);
    await admin.call('POST', `/orders/${order.id}/items`, {
      items: [{ menuItemId: meal.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    });
    order = await admin.call('GET', `/orders/${order.id}`);
    assert.equal(
      order.subtotalCents,
      36000,
      'Legacy append also excludes removed lines.'
    );
    await admin.call('POST', `/orders/${order.id}/cancel`, {
      reason: 'Replacement test cleanup',
    });
  });
  await test('Concurrent editors cannot remove a line twice and failed replacement stock rolls back every change', async () => {
    let order = await make(2),
      before = await stock();
    const request = input(order, {
      removals: [{ itemId: order.items[0].id, restoreStock: true }],
      reason: 'Concurrent correction',
    });
    const results = await Promise.all([
      admin.request('POST', `/orders/${order.id}/amend-items`, request),
      admin.request('POST', `/orders/${order.id}/amend-items`, {
        ...request,
        idempotencyKey: randomUUID(),
      }),
    ]);
    assert.deepEqual(results.map((row) => row.status).sort(), [200, 409]);
    assert.equal(await stock(), before + 0.5);
    order = await admin.call('GET', `/orders/${order.id}`);
    before = await stock();
    const count = Number(
      (
        await appPool.query(
          'SELECT count(*) FROM kot_tickets WHERE order_id=$1',
          [order.id]
        )
      ).rows[0].count
    );
    await amend(
      order,
      {
        removals: [{ itemId: order.items[0].id, restoreStock: true }],
        additions: [
          { menuItemId: meal.id, quantity: 99 },
          { menuItemId: meal.id, quantity: 99 },
          { menuItemId: meal.id, quantity: 99 },
        ],
        reason: 'Too much replacement stock',
      },
      409
    );
    const after = await admin.call('GET', `/orders/${order.id}`);
    assert.deepEqual(after.items, order.items);
    assert.deepEqual(after.removedItems, order.removedItems);
    assert.equal(after.updatedAt, order.updatedAt);
    assert.equal(await stock(), before);
    assert.equal(
      Number(
        (
          await appPool.query(
            'SELECT count(*) FROM kot_tickets WHERE order_id=$1',
            [order.id]
          )
        ).rows[0].count
      ),
      count
    );
    await admin.call('POST', `/orders/${order.id}/cancel`, {
      reason: 'Concurrency cleanup',
    });
  });
  await test('Split and merged bills exclude removed lines while preserving removal history on its source bill', async () => {
    let order = await make(3),
      before = await stock();
    order = await amend(order, {
      removals: [{ itemId: order.items[0].id, restoreStock: true }],
      reason: 'Remove before splitting',
    });
    await admin.call(
      'POST',
      `/orders/${order.id}/split`,
      {
        itemIds: [order.removedItems[0].id],
        reason: 'Cannot split removed',
        idempotencyKey: randomUUID(),
      },
      400
    );
    const split = await admin.call('POST', `/orders/${order.id}/split`, {
      itemIds: [order.items[0].id],
      reason: 'Two guests',
      idempotencyKey: randomUUID(),
    });
    assert.equal(split.source.items.length, 1);
    assert.equal(split.source.removedItems.length, 1);
    assert.equal(split.split.removedItems.length, 0);
    assert.equal(
      split.source.totalCents + split.split.totalCents,
      order.totalCents
    );
    await admin.call(
      'POST',
      `/orders/${split.source.id}/split`,
      {
        itemIds: [split.source.items[0].id],
        reason: 'Do not leave only removed rows',
        idempotencyKey: randomUUID(),
      },
      400
    );
    const merged = await admin.call('POST', `/orders/${split.split.id}/merge`, {
      sourceOrderIds: [split.source.id],
      reason: 'One combined bill',
      idempotencyKey: randomUUID(),
    });
    assert.equal(merged.target.items.length, 2);
    assert.equal(merged.target.totalCents, order.totalCents);
    assert.equal(merged.merged[0].removedItems.length, 1);
    await admin.call('POST', `/orders/${merged.target.id}/cancel`, {
      reason: 'Split merge cleanup',
    });
    assert.equal(await stock(), before + 1.5);
  });
  await test('Coupon edits use original terms once and reject invalid minimums or allocated coupon removals', async () => {
    const coupon = await admin.call(
      'POST',
      '/coupons',
      {
        code: 'AMEND_COUPON',
        kind: 'percent',
        value: 1000,
        minSubtotalCents: 20000,
        usageLimit: 1,
      },
      201
    );
    let order = await make(3, { couponCode: coupon.code });
    assert.equal(order.discountCents, 3600);
    await admin.call('PUT', `/coupons/${coupon.id}`, {
      code: coupon.code,
      kind: 'percent',
      value: 5000,
      minSubtotalCents: 0,
      usageLimit: 1,
      active: false,
    });
    const append = {
      items: [{ menuItemId: meal.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      order = await admin.call('POST', `/orders/${order.id}/items`, append);
      assert.equal(order.subtotalCents, 48000);
      assert.equal(order.discountCents, 4800);
      assert.equal(
        order.taxCents,
        Math.round((43200 * order.taxRateBps) / 10000)
      );
    }
    order = await amend(order, {
      removals: order.items
        .slice(0, 2)
        .map((item) => ({ itemId: item.id, restoreStock: true })),
      reason: 'Original coupon terms remain',
    });
    assert.equal(order.discountCents, 2400);
    assert.equal(
      (await admin.call('GET', '/coupons')).find((row) => row.id === coupon.id)
        .usesCount,
      1
    );
    await amend(
      order,
      {
        removals: [{ itemId: order.items[0].id, restoreStock: true }],
        reason: 'Would violate minimum',
      },
      409
    );
    const split = await admin.call('POST', `/orders/${order.id}/split`, {
      itemIds: [order.items[0].id],
      reason: 'Allocate coupon bill',
      idempotencyKey: randomUUID(),
    });
    const appended = await admin.call(
      'POST',
      `/orders/${split.source.id}/items`,
      {
        ...append,
        idempotencyKey: randomUUID(),
      }
    );
    assert.equal(appended.discountCents, split.source.discountCents);
    await amend(
      appended,
      {
        removals: [{ itemId: split.source.items[0].id, restoreStock: true }],
        additions: [{ menuItemId: meal.id, quantity: 1 }],
        reason: 'Cannot redistribute coupon by editing',
      },
      409
    );
    await admin.call('POST', `/orders/${split.source.id}/cancel`, {
      reason: 'Coupon test cleanup',
    });
    await admin.call('POST', `/orders/${split.split.id}/cancel`, {
      reason: 'Coupon test cleanup',
    });
  });
  await test('Amendments preserve redeemed loyalty once and reject removing its required bill value', async () => {
    const customer = await admin.call(
      'POST',
      '/customers',
      { name: 'Amendment loyalty guest' },
      201
    );
    const cheap = await admin.call(
      'POST',
      '/menu-items',
      {
        categoryId: menu.categoryId,
        name: 'Amendment low-price extra',
        description: '',
        priceCents: 50,
        isVeg: true,
        available: true,
        emoji: '🍽️',
        recipe: [],
      },
      201
    );
    const earned = await make(1, { customerId: customer.id });
    await admin.call('POST', `/orders/${earned.id}/pay`, {
      payments: [{ method: 'card', amountCents: earned.totalCents }],
    });
    let order = await make(1, {
      customerId: customer.id,
      items: [
        { menuItemId: meal.id, quantity: 1 },
        { menuItemId: cheap.id, quantity: 1 },
      ],
    });
    await admin.call('POST', `/orders/${order.id}/loyalty`, { points: 1 });
    order = await admin.call('GET', `/orders/${order.id}`);
    await amend(
      order,
      {
        removals: [
          {
            itemId: order.items.find((row) => row.menuItemId === meal.id).id,
            restoreStock: true,
          },
        ],
        reason: 'Remaining food cannot cover reward',
      },
      409
    );
    order = await amend(order, {
      removals: [
        {
          itemId: order.items.find((row) => row.menuItemId === cheap.id).id,
          restoreStock: false,
        },
      ],
      reason: 'Remove a small extra only',
    });
    assert.equal(order.discountCents, 100);
    assert.equal(order.loyaltyPointsRedeemed, 1);
    assert.equal(
      Number(
        (
          await appPool.query(
            "SELECT count(*) FROM loyalty_ledger WHERE order_id=$1 AND event='redeem'",
            [order.id]
          )
        ).rows[0].count
      ),
      1
    );
    await admin.call('POST', `/orders/${order.id}/cancel`, {
      reason: 'Loyalty amendment cleanup',
    });
    assert.equal(
      Number(
        (
          await appPool.query(
            "SELECT count(*) FROM loyalty_ledger WHERE order_id=$1 AND event='redeem_reversed'",
            [order.id]
          )
        ).rows[0].count
      ),
      1
    );
  });
  await test('Service roles can amend active orders while paid bills, kitchen users and unknown ingredient snapshots cannot', async () => {
    const password = 'Amend-' + randomBytes(18).toString('hex'),
      email = 'amend-waiter@example.test';
    await admin.call(
      'POST',
      '/staff',
      { name: 'Amendment waiter', email, password, role: 'waiter' },
      201
    );
    const waiter = new BrowserSession();
    await waiter.login(email, password);
    let order = await make(2);
    await kitchen.call(
      'POST',
      `/orders/${order.id}/amend-items`,
      input(order, { additions: [{ menuItemId: meal.id, quantity: 1 }] }),
      403
    );
    order = await waiter.call(
      'POST',
      `/orders/${order.id}/amend-items`,
      input(order, {
        removals: [{ itemId: order.items[0].id, restoreStock: false }],
        reason: 'Prepared meal rejected',
      })
    );
    await appPool.query(
      'UPDATE order_items SET stock_recorded=false WHERE id=$1',
      [order.items[0].id]
    );
    await amend(
      order,
      {
        removals: [{ itemId: order.items[0].id, restoreStock: false }],
        additions: [{ menuItemId: meal.id, quantity: 1 }],
        reason: 'Legacy line lacks stock snapshot',
      },
      409
    );
    await appPool.query(
      'UPDATE order_items SET stock_recorded=true WHERE id=$1',
      [order.items[0].id]
    );
    await admin.call('POST', `/orders/${order.id}/pay`, {
      payments: [{ method: 'card', amountCents: order.totalCents }],
    });
    await amend(
      order,
      { additions: [{ menuItemId: meal.id, quantity: 1 }] },
      409
    );
    await waiter.call('POST', '/auth/logout', {});
  });
  await test('Paid sales and pickup counts contain only active food after amendment', async () => {
    let order = await make(3);
    order = await amend(order, {
      removals: [{ itemId: order.items[0].id, restoreStock: false }],
      reason: 'Prepared waste excluded from sales',
    });
    await kitchen.call('PATCH', `/kots/${order.kotTickets[0].id}/status`, {
      status: 'preparing',
    });
    await kitchen.call('PATCH', `/kots/${order.kotTickets[0].id}/status`, {
      status: 'ready',
    });
    const tokens = await admin.call('GET', '/pickup-tokens');
    assert.equal(tokens.find((row) => row.orderId === order.id).itemCount, 2);
    await admin.call('POST', `/orders/${order.id}/pay`, {
      payments: [{ method: 'card', amountCents: order.totalCents }],
    });
    const report = await admin.call(
      'GET',
      '/reports/sales-items?q=Amendment%20meal'
    );
    const db = await appPool.query(
      "SELECT sum(i.quantity)::integer AS quantity,sum(i.total_cents)::integer AS amount FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.menu_item_id=$1 AND i.voided_at IS NULL AND o.payment_status='paid'",
      [meal.id]
    );
    assert.equal(
      report.items.find((row) => row.menuItemId === meal.id).quantity,
      db.rows[0].quantity
    );
    assert.equal(
      report.items.find((row) => row.menuItemId === meal.id).itemSalesCents,
      db.rows[0].amount
    );
  });
}
