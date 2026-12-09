import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';

export async function verifyBillingAdjustments({
  test,
  admin,
  menu,
  appPool,
  BrowserSession,
}) {
  assert.match(
    (await appPool.query('SELECT current_database() AS name')).rows[0].name,
    /^poss_test_/
  );
  const originalSettings = (await admin.call('GET', '/bootstrap')).settings;
  const saveSettings = (enabled) =>
    admin.call('PUT', '/settings', {
      ...originalSettings,
      taxRateBps: 500,
      roundOffEnabled: enabled,
    });
  const dishInput = {
    categoryId: menu.categoryId,
    name: 'Discount and round-off fixture',
    description: '',
    priceCents: 10101,
    isVeg: true,
    available: true,
    emoji: '🍚',
    recipe: [],
  };
  const dish = await admin.call('POST', '/menu-items', dishInput, 201);
  const input = (extra = {}) => ({
    type: 'takeaway',
    items: [{ menuItemId: dish.id, quantity: 1 }],
    idempotencyKey: randomUUID(),
    ...extra,
  });
  const make = (extra = {}) => admin.call('POST', '/orders', input(extra), 201);
  const check = (order) => {
    assert.equal(
      order.totalCents,
      order.subtotalCents -
        order.discountCents +
        order.taxCents +
        order.roundOffCents
    );
    assert.equal(
      order.roundOffCents,
      order.roundOffEnabled
        ? Math.round(
            (order.subtotalCents - order.discountCents + order.taxCents) / 100
          ) *
            100 -
            (order.subtotalCents - order.discountCents + order.taxCents)
        : 0
    );
    if (order.discountType === 'percent')
      assert.ok(
        order.discountPercentBps >= 0 && order.discountPercentBps <= 10000
      );
  };
  let legacy, percentage, settled;
  try {
    await test('New-order round-off setting is persisted while existing bills retain their original paise policy', async () => {
      await saveSettings(false);
      legacy = await make();
      assert.equal(legacy.roundOffEnabled, false);
      assert.equal(legacy.roundOffCents, 0);
      assert.equal(legacy.totalCents, 10606);
      await saveSettings(true);
      const legacySave = { ...originalSettings, taxRateBps: 500 };
      delete legacySave.roundOffEnabled;
      assert.equal(
        (await admin.call('PUT', '/settings', legacySave)).roundOffEnabled,
        true
      );
      legacy = await admin.call('POST', `/orders/${legacy.id}/items`, {
        items: [{ menuItemId: dish.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      });
      assert.equal(legacy.roundOffEnabled, false);
      check(legacy);
      const rounded = await make();
      assert.equal(rounded.roundOffEnabled, true);
      assert.equal(rounded.totalCents, 10600);
      assert.equal(rounded.roundOffCents, -6);
      check(rounded);
      await admin.call(
        'POST',
        `/orders/${rounded.id}/merge`,
        {
          sourceOrderIds: [legacy.id],
          reason: 'Different policies',
          idempotencyKey: randomUUID(),
        },
        409
      );
    });
    await test('Percentage orders persist their rate, exact calculated discount and rounded payable with safe retry', async () => {
      const payload = input({
        discountType: 'percent',
        discountPercentBps: 1234,
      });
      percentage = await admin.call('POST', '/orders', payload, 201);
      assert.equal(percentage.discountType, 'percent');
      assert.equal(percentage.discountPercentBps, 1234);
      assert.equal(percentage.discountCents, 1246);
      assert.equal(percentage.taxCents, 443);
      assert.equal(percentage.roundOffCents, 2);
      assert.equal(percentage.totalCents, 9300);
      assert.equal(percentage.taxRateBps, 500);
      check(percentage);
      assert.equal(
        (await admin.call('POST', '/orders', payload)).id,
        percentage.id
      );
      await admin.call(
        'POST',
        '/orders',
        { ...payload, discountPercentBps: 1235 },
        409
      );
      for (const extra of [
        { discountPercentBps: 10001 },
        { discountPercentBps: 1.25 },
        { discountCents: 1 },
        { couponCode: 'MANUAL' },
        { roundOffCents: 1 },
      ])
        await admin.call(
          'POST',
          '/orders',
          { ...payload, idempotencyKey: randomUUID(), ...extra },
          400
        );
    });
    await test('Percentage discounts update after append and item removal and retain their rounding policy after settings change', async () => {
      percentage = await admin.call('POST', `/orders/${percentage.id}/items`, {
        items: [{ menuItemId: dish.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      });
      assert.equal(
        percentage.discountCents,
        Math.round(percentage.subtotalCents * 0.1234)
      );
      check(percentage);
      await saveSettings(false);
      percentage = await admin.call(
        'POST',
        `/orders/${percentage.id}/amend-items`,
        {
          idempotencyKey: randomUUID(),
          expectedUpdatedAt: percentage.updatedAt,
          removals: [{ itemId: percentage.items[0].id, restoreStock: true }],
          reason: 'One guest changed plans',
        }
      );
      assert.equal(percentage.discountCents, 1246);
      assert.equal(percentage.roundOffEnabled, true);
      check(percentage);
      percentage = await admin.call(
        'PATCH',
        `/orders/${percentage.id}/discount`,
        {
          discountType: 'percent',
          discountPercentBps: 10000,
          reason: 'Complimentary service',
        }
      );
      assert.equal(percentage.discountCents, percentage.subtotalCents);
      assert.equal(percentage.totalCents, 0);
      percentage = await admin.call(
        'PATCH',
        `/orders/${percentage.id}/discount`,
        { discountCents: 101, reason: 'Fixed manager discount' }
      );
      assert.equal(percentage.discountType, 'amount');
      assert.equal(percentage.discountPercentBps, 0);
      assert.equal(percentage.discountCents, 101);
      check(percentage);
      await saveSettings(true);
    });
    await test('Held percentage drafts preserve their mode and recalculate using current item prices when sent', async () => {
      const payload = input({
        discountType: 'percent',
        discountPercentBps: 1234,
      });
      let draft = await admin.call('POST', '/drafts', payload, 201);
      assert.equal(draft.discountCents, 0);
      assert.equal(draft.discountType, 'percent');
      assert.equal(draft.discountPercentBps, 1234);
      const { idempotencyKey, ...update } = payload;
      draft = await admin.call('PUT', `/drafts/${draft.id}`, {
        ...update,
        items: [{ menuItemId: dish.id, quantity: 2 }],
        revision: draft.revision,
      });
      await admin.call('PUT', `/menu-items/${dish.id}`, {
        ...dishInput,
        priceCents: 20101,
      });
      const order = await admin.call('POST', `/drafts/${draft.id}/send`, {
        revision: draft.revision,
      });
      assert.equal(order.subtotalCents, 40202);
      assert.equal(order.discountCents, 4961);
      assert.equal(order.discountPercentBps, 1234);
      check(order);
      assert.equal(
        (
          await admin.call('POST', `/drafts/${draft.id}/send`, {
            revision: draft.revision,
          })
        ).id,
        order.id
      );
      await admin.call('PUT', `/menu-items/${dish.id}`, dishInput);
    });
    await test('Splits conserve base money, merge rerounds once, and mixed percentage rates become an amount discount', async () => {
      const original = await make({
        discountType: 'percent',
        discountPercentBps: 1234,
        items: [
          { menuItemId: dish.id, quantity: 1 },
          { menuItemId: dish.id, quantity: 1 },
        ],
      });
      const split = await admin.call('POST', `/orders/${original.id}/split`, {
        itemIds: [original.items[0].id],
        reason: 'Separate guests',
        idempotencyKey: randomUUID(),
      });
      for (const key of ['subtotalCents', 'discountCents', 'taxCents'])
        assert.equal(split.source[key] + split.split[key], original[key]);
      for (const order of [split.source, split.split]) {
        check(order);
        assert.equal(order.discountPercentBps, 1234);
      }
      const merged = await admin.call(
        'POST',
        `/orders/${split.source.id}/merge`,
        {
          sourceOrderIds: [split.split.id],
          reason: 'Guests paying together',
          idempotencyKey: randomUUID(),
        }
      );
      check(merged.target);
      assert.equal(merged.target.totalCents, original.totalCents);
      assert.equal(merged.target.discountType, 'percent');
      assert.equal(merged.merged[0].roundOffCents, 0);
      assert.equal(
        merged.merged[0].billSnapshot.roundOffCents,
        split.split.roundOffCents
      );
      const other = await make({
        discountType: 'percent',
        discountPercentBps: 1000,
      });
      const different = await admin.call(
        'POST',
        `/orders/${merged.target.id}/merge`,
        {
          sourceOrderIds: [other.id],
          reason: 'Combine different offers',
          idempotencyKey: randomUUID(),
        }
      );
      assert.equal(different.target.discountType, 'amount');
      assert.equal(different.target.discountPercentBps, 0);
      assert.equal(
        different.target.discountCents,
        merged.target.discountCents + other.discountCents
      );
      check(different.target);
    });
    await test('Recalculating a split percentage clears its allocated tax residue in the stored bill', async () => {
      const tiny = [];
      for (const priceCents of [38, 45, 0])
        tiny.push(
          await admin.call(
            'POST',
            '/menu-items',
            {
              ...dishInput,
              name: `Tiny tax fixture ${priceCents}`,
              priceCents,
            },
            201
          )
        );
      const original = await make({
        discountType: 'percent',
        discountPercentBps: 7500,
        items: [
          { menuItemId: tiny[0].id, quantity: 1 },
          { menuItemId: tiny[1].id, quantity: 1 },
        ],
      });
      const split = await admin.call('POST', `/orders/${original.id}/split`, {
        itemIds: [
          original.items.find((row) => row.menuItemId === tiny[0].id).id,
        ],
        reason: 'Tax residue regression',
        idempotencyKey: randomUUID(),
      });
      assert.equal(split.split.taxAdjustmentCents, -1);
      const changed = await admin.call(
        'POST',
        `/orders/${split.split.id}/items`,
        {
          items: [{ menuItemId: tiny[2].id, quantity: 1 }],
          idempotencyKey: randomUUID(),
        }
      );
      assert.equal(changed.discountCents, 29);
      assert.equal(changed.taxAdjustmentCents, 0);
      assert.equal(changed.taxCents, 0);
      check(changed);
    });
    await test('Guest quotes persist their rounding policy and reject tax changes hidden by a rounded total', async () => {
      const link = await admin.call(
        'POST',
        '/guest-links',
        { name: 'Rounded quote fixture', kind: 'kiosk' },
        201
      );
      const token = link.path.split('/').at(-1);
      const guestInput = () => ({
        clientKey: randomUUID(),
        items: [{ menuItemId: dish.id, quantity: 1 }],
      });
      assert.equal(
        (await admin.call('GET', `/guest/${token}`)).restaurant.roundOffEnabled,
        true
      );
      const rounded = await admin.call(
        'POST',
        `/guest/${token}/orders`,
        guestInput(),
        201
      );
      assert.equal(rounded.quotedRoundOffCents, -6);
      assert.equal(rounded.quotedRoundOffEnabled, true);
      await saveSettings(false);
      const acceptedRounded = await admin.call(
        'POST',
        `/guest-requests/${rounded.id}/accept`,
        {}
      );
      assert.equal(acceptedRounded.order.totalCents, rounded.quotedTotalCents);
      assert.equal(acceptedRounded.order.roundOffEnabled, true);
      check(acceptedRounded.order);
      const exact = await admin.call(
        'POST',
        `/guest/${token}/orders`,
        guestInput(),
        201
      );
      assert.equal(exact.quotedTotalCents, 10606);
      await saveSettings(true);
      const acceptedExact = await admin.call(
        'POST',
        `/guest-requests/${exact.id}/accept`,
        {}
      );
      assert.equal(acceptedExact.order.totalCents, 10606);
      assert.equal(acceptedExact.order.roundOffEnabled, false);
      check(acceptedExact.order);
      const changedTax = await admin.call(
        'POST',
        `/guest/${token}/orders`,
        guestInput(),
        201
      );
      await admin.call('PUT', '/settings', {
        ...originalSettings,
        taxRateBps: 501,
        roundOffEnabled: true,
      });
      await admin.call(
        'POST',
        `/guest-requests/${changedTax.id}/accept`,
        {},
        409
      );
      await saveSettings(true);
      const accepted = await admin.call(
        'POST',
        `/guest-requests/${changedTax.id}/accept`,
        {}
      );
      assert.equal(accepted.order.totalCents, changedTax.quotedTotalCents);
      check(accepted.order);
      await admin.call('POST', `/guest-links/${link.id}/deactivate`, {});
    });
    await test('Settlement, refund and cancellation use and preserve rounded money', async () => {
      settled = await make({
        discountType: 'percent',
        discountPercentBps: 1234,
      });
      await admin.call(
        'POST',
        `/orders/${settled.id}/pay`,
        {
          payments: [
            {
              method: 'cash',
              amountCents: settled.totalCents - settled.roundOffCents,
            },
          ],
        },
        400
      );
      settled = await admin.call('POST', `/orders/${settled.id}/pay`, {
        payments: [{ method: 'cash', amountCents: settled.totalCents }],
      });
      assert.equal(
        settled.payments.reduce((sum, row) => sum + row.amountCents, 0),
        settled.totalCents
      );
      const refunded = await admin.call(
        'POST',
        `/orders/${settled.id}/refund`,
        { reason: 'Rounding regression refund' }
      );
      assert.equal(refunded.totalCents, settled.totalCents);
      assert.equal(refunded.roundOffCents, settled.roundOffCents);
      check(refunded);
      const cancelled = await admin.call(
        'POST',
        `/orders/${percentage.id}/cancel`,
        { reason: 'Rounding regression cancellation' }
      );
      assert.equal(cancelled.totalCents, percentage.totalCents);
      check(cancelled);
      const mismatch = await appPool.query(
        'SELECT id FROM orders WHERE total_cents::bigint<>subtotal_cents::bigint-discount_cents+tax_cents+round_off_cents OR (round_off_enabled AND total_cents%100<>0)'
      );
      assert.equal(mismatch.rows.length, 0);
    });
    await test('Waiters cannot authorize percentage discounts on new orders, held drafts or existing bills', async () => {
      const password = 'Test-' + randomBytes(18).toString('hex');
      const email = `discount-waiter-${randomUUID()}@example.test`;
      await admin.call(
        'POST',
        '/staff',
        { name: 'Discount test waiter', email, password, role: 'waiter' },
        201
      );
      const waiter = new BrowserSession();
      await waiter.login(email, password);
      const payload = input({ discountType: 'percent', discountPercentBps: 1 });
      await waiter.call('POST', '/orders', payload, 403);
      await waiter.call('POST', '/drafts', payload, 403);
      await waiter.call(
        'PATCH',
        `/orders/${legacy.id}/discount`,
        {
          discountType: 'percent',
          discountPercentBps: 1000,
          reason: 'Unauthorized offer',
        },
        403
      );
    });
  } finally {
    await admin.call('PUT', '/settings', originalSettings);
  }
}
