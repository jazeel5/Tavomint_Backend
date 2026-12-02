import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function verifyBills({
  test,
  admin,
  kitchen,
  stock,
  menu,
  table,
}) {
  const latest = (await admin.call('GET', '/bootstrap')).menuItems.find(
    (row) => row.id === menu.id
  );
  const perServing = latest.recipe[0]?.quantity || 0;
  let original, source, child, before, splitInput;
  const create = (type = 'takeaway', quantity = 1, discountCents = 0) => ({
    type,
    ...(type === 'dine_in' ? { tableId: table.id } : {}),
    discountCents,
    items: [{ menuItemId: menu.id, quantity, notes: 'Billing test' }],
    idempotencyKey: randomUUID(),
  });
  await test('Bill splitting conserves money and moves only selected ingredient snapshots', async () => {
    before = await stock();
    original = await admin.call(
      'POST',
      '/orders',
      {
        ...create('dine_in', 1, 1),
        items: [
          { menuItemId: menu.id, quantity: 1, notes: 'First guest' },
          { menuItemId: menu.id, quantity: 2, notes: 'Second guest' },
        ],
      },
      201
    );
    splitInput = {
      itemIds: [original.items.find((i) => i.quantity === 2).id],
      reason: 'Guests paying separately',
      idempotencyKey: randomUUID(),
    };
    const result = await admin.call(
      'POST',
      `/orders/${original.id}/split`,
      splitInput
    );
    source = result.source;
    child = result.split;
    for (const field of [
      'subtotalCents',
      'discountCents',
      'taxCents',
      'totalCents',
    ])
      assert.equal(source[field] + child[field], original[field]);
    assert.equal(child.tableId, null);
    assert.equal(child.serviceTableId, table.id);
    assert.equal(source.items.length, 1);
    assert.equal(child.items.length, 1);
    assert.equal(source.kotTickets.length, 1);
    assert.equal(child.kotTickets[0].id, original.kotTickets[0].id);
    assert.equal(
      child.kotTickets[0].items.length,
      2,
      'Original KOT remains intact rather than being reissued.'
    );
    assert.equal(await stock(), before - perServing * 3);
    assert.ok(
      source.linkedBills.some(
        (bill) => bill.id === child.id && bill.relation === 'split_child'
      )
    );
  });
  await test('Split replay is safe and an entire remaining bill cannot be moved by split', async () => {
    const replay = await admin.call(
      'POST',
      `/orders/${source.id}/split`,
      splitInput
    );
    assert.equal(replay.split.id, child.id);
    await admin.call(
      'POST',
      `/orders/${source.id}/split`,
      { ...splitInput, reason: 'Changed details' },
      409
    );
    await admin.call(
      'POST',
      `/orders/${source.id}/split`,
      {
        itemIds: [source.items[0].id],
        reason: 'Move everything',
        idempotencyKey: randomUUID(),
      },
      400
    );
    assert.equal(await stock(), before - perServing * 3);
  });
  await test('Shared kitchen progress updates both bills without creating another ticket', async () => {
    const ticket = original.kotTickets[0];
    await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
      status: 'preparing',
    });
    await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
      status: 'ready',
    });
    source = await admin.call('GET', `/orders/${source.id}`);
    child = await admin.call('GET', `/orders/${child.id}`);
    assert.equal(source.status, 'ready');
    assert.equal(child.status, 'ready');
    assert.equal(source.kotTickets[0].id, child.kotTickets[0].id);
  });
  await test('Split seating stays occupied until every sibling is settled or cancelled', async () => {
    await admin.call('POST', `/orders/${source.id}/pay`, {
      payments: [{ method: 'cash', amountCents: source.totalCents }],
    });
    const occupied = (await admin.call('GET', '/bootstrap')).tables.find(
      (row) => row.id === table.id
    );
    assert.equal(occupied.status, 'occupied');
    assert.equal(occupied.activeOrderId, child.id);
    await admin.call('POST', '/orders', create('dine_in'), 409);
    await admin.call('DELETE', `/tables/${table.id}`, undefined, 409);
    child = await admin.call('POST', `/orders/${child.id}/cancel`, {
      reason: 'Second guest cancelled',
    });
    assert.equal(
      await stock(),
      before - perServing,
      'Only the cancelled child ingredients are restored.'
    );
    assert.ok(
      child.kotTickets[0].items.some(
        (i) => i.billId === child.id && i.billStatus === 'cancelled'
      )
    );
    assert.equal(
      (await admin.call('GET', '/bootstrap')).tables.find(
        (row) => row.id === table.id
      ).status,
      'available'
    );
  });
  let target, mergeSource, mergeInput, mergeBefore;
  await test('Merging unpaid bills preserves source snapshots and original kitchen tickets', async () => {
    mergeBefore = await stock();
    target = await admin.call('POST', '/orders', create('takeaway', 1, 1), 201);
    mergeSource = await admin.call(
      'POST',
      '/orders',
      create('takeaway', 2, 2),
      201
    );
    const total = target.totalCents + mergeSource.totalCents,
      originalSource = mergeSource;
    mergeInput = {
      sourceOrderIds: [mergeSource.id],
      reason: 'One guest settling both bills',
      idempotencyKey: randomUUID(),
    };
    const result = await admin.call(
      'POST',
      `/orders/${target.id}/merge`,
      mergeInput
    );
    target = result.target;
    mergeSource = result.merged[0];
    assert.equal(target.totalCents, total);
    assert.equal(mergeSource.status, 'merged');
    assert.equal(mergeSource.totalCents, 0);
    assert.equal(mergeSource.items.length, 0);
    assert.equal(
      mergeSource.billSnapshot.totalCents,
      originalSource.totalCents
    );
    assert.equal(mergeSource.billSnapshot.items.length, 1);
    assert.equal(target.items.length, 2);
    assert.equal(target.kotTickets.length, 2);
    assert.equal(await stock(), mergeBefore - perServing * 3);
    await admin.call(
      'POST',
      `/orders/${mergeSource.id}/pay`,
      { payments: [{ method: 'cash', amountCents: 0 }] },
      409
    );
  });
  await test('Merge replay does not duplicate items and cancellation restores merged stock once', async () => {
    const replay = await admin.call(
      'POST',
      `/orders/${target.id}/merge`,
      mergeInput
    );
    assert.equal(replay.target.items.length, 2);
    assert.equal(replay.target.totalCents, target.totalCents);
    const cancelled = await admin.call('POST', `/orders/${target.id}/cancel`, {
      reason: 'Merged group cancelled',
    });
    assert.equal(await stock(), mergeBefore);
    assert.ok(
      cancelled.kotTickets.every((ticket) => ticket.status === 'cancelled')
    );
    const history = await admin.call('GET', '/orders/history?status=merged');
    assert.ok(history.items.some((order) => order.id === mergeSource.id));
    await admin.call(
      'POST',
      `/orders/${target.id}/cancel`,
      { reason: 'Duplicate cancellation' },
      409
    );
    assert.equal(await stock(), mergeBefore);
  });
  await test('Coupon split and merge conserve one discount and one redemption without reopening usage', async () => {
    const initialStock = await stock();
    const coupon = await admin.call(
      'POST',
      '/coupons',
      {
        code: 'BILL_ALLOCATION',
        kind: 'fixed',
        value: 1,
        usageLimit: 1,
        minSubtotalCents: 1,
      },
      201
    );
    const original = await admin.call(
      'POST',
      '/orders',
      {
        ...create(),
        couponCode: coupon.code,
        items: [
          { menuItemId: menu.id, quantity: 1 },
          { menuItemId: menu.id, quantity: 1 },
        ],
      },
      201
    );
    const split = await admin.call('POST', `/orders/${original.id}/split`, {
      itemIds: [original.items[0].id],
      reason: 'Separate coupon bill',
      idempotencyKey: randomUUID(),
    });
    assert.equal(split.source.discountCents + split.split.discountCents, 1);
    assert.equal(
      split.source.totalCents + split.split.totalCents,
      original.totalCents
    );
    assert.equal(split.split.couponCode, coupon.code);
    await admin.call(
      'PATCH',
      `/orders/${split.split.id}/discount`,
      { discountCents: 0, reason: 'Cannot replace coupon' },
      409
    );
    const merged = await admin.call('POST', `/orders/${original.id}/merge`, {
      sourceOrderIds: [split.split.id],
      reason: 'Rejoin coupon bill',
      idempotencyKey: randomUUID(),
    });
    assert.equal(merged.target.discountCents, 1);
    assert.equal(merged.target.totalCents, original.totalCents);
    assert.equal(
      (await admin.call('GET', '/coupons')).find((c) => c.id === coupon.id)
        .usesCount,
      1
    );
    await admin.call('POST', `/orders/${original.id}/cancel`, {
      reason: 'Coupon allocation cleanup',
    });
    await admin.call(
      'POST',
      '/orders',
      { ...create(), couponCode: coupon.code },
      409
    );
    assert.equal(await stock(), initialStock);
  });
  await test('Redeemed loyalty remains with its bill and rejects split, merge, discount and customer transfer', async () => {
    const customer = await admin.call(
      'POST',
      '/customers',
      { name: 'Bill loyalty ownership' },
      201
    );
    const rewardMenu = await admin.call(
      'POST',
      '/menu-items',
      {
        categoryId: menu.categoryId,
        name: 'Bill loyalty meal',
        description: '',
        priceCents: 10000,
        isVeg: true,
        available: true,
        emoji: '🍽️',
        recipe: [],
      },
      201
    );
    const make = (items = [{ menuItemId: rewardMenu.id, quantity: 1 }]) =>
      admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          customerId: customer.id,
          items,
          idempotencyKey: randomUUID(),
        },
        201
      );
    const earned = await make();
    await admin.call('POST', `/orders/${earned.id}/pay`, {
      payments: [{ method: 'card', amountCents: earned.totalCents }],
    });
    const funded = await make([
      { menuItemId: rewardMenu.id, quantity: 1 },
      { menuItemId: rewardMenu.id, quantity: 1 },
    ]);
    await admin.call('POST', `/orders/${funded.id}/loyalty`, { points: 1 });
    const other = await make();
    await admin.call(
      'POST',
      `/orders/${funded.id}/split`,
      {
        itemIds: [funded.items[0].id],
        reason: 'Loyalty ownership test',
        idempotencyKey: randomUUID(),
      },
      409
    );
    for (const [target, source] of [
      [funded, other],
      [other, funded],
    ])
      await admin.call(
        'POST',
        `/orders/${target.id}/merge`,
        {
          sourceOrderIds: [source.id],
          reason: 'Loyalty ownership test',
          idempotencyKey: randomUUID(),
        },
        409
      );
    await admin.call(
      'PATCH',
      `/orders/${funded.id}/discount`,
      { discountCents: 0, reason: 'Cannot replace redeemed points' },
      409
    );
    await admin.call(
      'PATCH',
      `/orders/${funded.id}/metadata`,
      { customerId: null },
      409
    );
    await admin.call('POST', `/orders/${funded.id}/cancel`, {
      reason: 'Loyalty bill cleanup',
    });
    await admin.call('POST', `/orders/${other.id}/cancel`, {
      reason: 'Loyalty bill cleanup',
    });
    await admin.call('POST', `/orders/${earned.id}/refund`, {
      reason: 'Loyalty funding cleanup',
    });
    const account = (
      await admin.call('GET', `/loyalty/customers/${customer.id}`)
    ).account;
    assert.equal(account.balancePoints, 0);
    assert.equal(account.reversalDebtPoints, 0);
    await admin.call('DELETE', `/menu-items/${rewardMenu.id}`);
  });
}
