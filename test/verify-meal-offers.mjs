import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function verifyMealOffers({
  test,
  admin,
  kitchen,
  menu,
  appPool,
}) {
  assert.match(
    (await appPool.query('SELECT current_database() AS name')).rows[0].name,
    /^poss_test_/
  );
  const ingredient = await admin.call(
    'POST',
    '/inventory',
    {
      name: 'Offer ingredients',
      unit: 'kg',
      quantity: 100,
      lowStockThreshold: 0,
      costCents: 100,
    },
    201
  );
  const extraKitchen = await admin.call(
    'POST',
    '/kitchens',
    { name: 'Offer dessert kitchen', printerKey: 'offer_dessert' },
    201
  );
  const makeDish = (name, priceCents = 10000, kitchenId, recipeQuantity = 1) =>
    admin.call(
      'POST',
      '/menu-items',
      {
        categoryId: menu.categoryId,
        name,
        description: '',
        priceCents,
        isVeg: false,
        available: true,
        emoji: '🍗',
        ...(kitchenId ? { kitchenId } : {}),
        recipe: recipeQuantity
          ? [{ inventoryId: ingredient.id, quantity: recipeQuantity }]
          : [],
      },
      201
    );
  const options = (mealOptions, variants = []) => ({
    shortCode: null,
    servicePrices: {},
    variants,
    addOns: [],
    ...(mealOptions ? { mealOptions } : {}),
  });
  const a = await makeDish('Offer Chicken Mandi', 80000),
    b = await makeDish('Offer Alfahm Mandi', 80000, extraKitchen.id),
    free = await makeDish('Offer Cream Kunafa', 25000, extraKitchen.id, 0.25),
    offer = await makeDish('Any two test mandi', 129901, undefined, 0);
  const sized = await admin.call(
    'PUT',
    `/menu-items/${a.id}/options`,
    options(null, [
      {
        name: 'Full',
        priceCents: 80000,
        available: true,
        recipe: [{ inventoryId: ingredient.id, quantity: 2 }],
      },
    ])
  );
  const ca = {
      id: randomUUID(),
      menuItemId: a.id,
      variantId: sized.variants[0].id,
    },
    cb = { id: randomUUID(), menuItemId: b.id, variantId: null },
    cf = { id: randomUUID(), menuItemId: free.id, variantId: null };
  const config = {
    combo: { count: 2, choices: [ca, cb] },
    complimentary: { count: 1, required: false, choices: [cf] },
  };
  const selection = {
    menuItemId: offer.id,
    quantity: 1,
    comboChoices: [
      { choiceId: ca.id, quantity: 1 },
      { choiceId: cb.id, quantity: 1 },
    ],
    complimentaryChoices: [{ choiceId: cf.id, quantity: 1 }],
  };
  const request = (items) => ({
    type: 'takeaway',
    items,
    idempotencyKey: randomUUID(),
  });
  const create = (items) => admin.call('POST', '/orders', request(items), 201);
  const stock = async () =>
    Number(
      (
        await appPool.query('SELECT quantity FROM inventory WHERE id=$1', [
          ingredient.id,
        ])
      ).rows[0].quantity
    );
  const cancel = (o) =>
    admin.call('POST', `/orders/${o.id}/cancel`, {
      reason: 'Offer verification cleanup',
    });
  let order;
  const printConfig = await admin.call('GET', '/printing/settings');
  await test('Offers validate eligible sizes and management access, with named choices in staff and guest menus', async () => {
    await kitchen.call(
      'PUT',
      `/menu-items/${offer.id}/options`,
      options(config),
      403
    );
    await admin.call(
      'PUT',
      `/menu-items/${offer.id}/options`,
      options({
        ...config,
        combo: { count: 2, choices: [{ ...ca, variantId: null }] },
      }),
      400
    );
    const result = await admin.call(
      'PUT',
      `/menu-items/${offer.id}/options`,
      options(config)
    );
    assert.match(result.mealOptions.combo.choices[0].name, /Full/);
    // Old clients may save prices without clearing the offer.
    assert.equal(
      (await admin.call('PUT', `/menu-items/${offer.id}/options`, options()))
        .mealOptions.combo.count,
      2
    );
  });
  await test('Mixed combos consume selected recipes, route real dishes to two kitchens and keep exact fixed totals and free items', async () => {
    const before = await stock(),
      payload = request([selection]);
    order = await admin.call('POST', '/orders', payload, 201);
    assert.equal(order.subtotalCents, 129901);
    assert.equal(order.items.length, 3);
    assert.equal(order.items.find((i) => i.isComplimentary).unitPriceCents, 0);
    assert.equal(order.kotTickets.length, 2);
    assert.equal(order.kotTickets.flatMap((k) => k.items).length, 3);
    assert.ok(
      order.kotTickets
        .find((k) => k.kitchenId === extraKitchen.id)
        .items.every((i) => [b.id, free.id].includes(i.menuItemId))
    );
    assert.equal(before - (await stock()), 3.25);
    const replay = await admin.call('POST', '/orders', payload, 200);
    assert.equal(replay.id, order.id);
    assert.equal(before - (await stock()), 3.25);
  });
  await test('Complimentary bill and KOT switches apply independently without changing payable totals', async () => {
    const current = {
      ...printConfig,
      kot: { ...printConfig.kot, showComplimentary: true },
      receipt: { ...printConfig.receipt, showComplimentary: false },
    };
    await admin.call('PUT', '/printing/settings', current);
    const preview = (kind, sourceId) =>
      admin.call('POST', '/printing/preview', { kind, sourceId });
    assert.ok(
      (
        await preview(
          'kot',
          order.kotTickets.find((k) => k.kitchenId === extraKitchen.id).id
        )
      ).html.includes('Offer Cream Kunafa')
    );
    assert.ok(
      !(await preview('receipt', order.id)).html.includes('Offer Cream Kunafa')
    );
    await admin.call('PUT', '/printing/settings', {
      ...current,
      kot: { ...current.kot, showComplimentary: false },
      receipt: { ...current.receipt, showComplimentary: true },
    });
    assert.ok(
      !(
        await preview(
          'kot',
          order.kotTickets.find((k) => k.kitchenId === extraKitchen.id).id
        )
      ).html.includes('Offer Cream Kunafa')
    );
    assert.ok(
      (await preview('receipt', order.id)).html.includes('Complimentary')
    );
    assert.equal(
      (await admin.call('GET', `/orders/${order.id}`)).subtotalCents,
      129901
    );
    await admin.call('PUT', '/printing/settings', printConfig);
    await cancel(order);
  });
  await test('Two identical dishes consolidate quantity; malformed or stale picks cannot bypass pricing or consume stock', async () => {
    const repeated = await create([
      {
        ...selection,
        comboChoices: [{ choiceId: cb.id, quantity: 2 }],
        complimentaryChoices: [],
      },
    ]);
    assert.equal(
      repeated.items.reduce((sum, i) => sum + i.quantity, 0),
      2
    );
    assert.equal(repeated.subtotalCents, 129901);
    await cancel(repeated);
    const before = await stock();
    for (const comboChoices of [
      [],
      [{ choiceId: ca.id, quantity: 1 }],
      [{ choiceId: ca.id, quantity: 3 }],
      [{ choiceId: randomUUID(), quantity: 2 }],
    ]) {
      const status =
        comboChoices[0]?.choiceId &&
        ![ca.id, cb.id].includes(comboChoices[0].choiceId)
          ? 409
          : 400;
      await admin.call(
        'POST',
        '/orders',
        request([{ ...selection, comboChoices }]),
        status
      );
    }
    await admin.call(
      'POST',
      '/orders',
      request([{ ...selection, isComplimentary: true }]),
      400
    );
    assert.equal(await stock(), before);
  });
  await test('Split and removal keep entire offers together, restore their stock and create crossed-out kitchen amendments', async () => {
    const whole = await create([selection, { menuItemId: b.id, quantity: 1 }]);
    const one = whole.items.find((i) => i.meal);
    const split = await admin.call('POST', `/orders/${whole.id}/split`, {
      itemIds: [one.id],
      reason: 'Separate complete offer',
      idempotencyKey: randomUUID(),
    });
    assert.equal(split.split.items.length, 3);
    assert.equal(split.split.subtotalCents, 129901);
    assert.equal(split.source.items.length, 1);
    await cancel(split.split);
    await cancel(split.source);
    const amended = await create([
      selection,
      { menuItemId: b.id, quantity: 1 },
    ]);
    const before = await stock();
    const payload = {
      idempotencyKey: randomUUID(),
      expectedUpdatedAt: amended.updatedAt,
      removals: [
        { itemId: amended.items.find((i) => i.meal).id, restoreStock: true },
      ],
      additions: [{ menuItemId: b.id, quantity: 1 }],
      reason: 'Replace combo',
    };
    const updated = await admin.call(
      'POST',
      `/orders/${amended.id}/amend-items`,
      payload
    );
    assert.equal(updated.removedItems.length, 3);
    assert.equal(updated.items.length, 2);
    assert.equal((await stock()) - before, 2.25);
    assert.ok(
      updated.kotTickets.some((k) =>
        k.changeItems?.some(
          (i) => i.isComplimentary && i.changeAction === 'remove'
        )
      )
    );
    assert.equal(
      (await admin.call('POST', `/orders/${amended.id}/amend-items`, payload))
        .items.length,
      2
    );
    await cancel(updated);
  });
  await test('Saved and guest orders retain offer choices and charge the combo price when sent or accepted', async () => {
    const draft = await admin.call(
      'POST',
      '/drafts',
      request([selection]),
      201
    );
    assert.deepEqual(
      draft.items[0].comboChoices.map((i) => i.quantity),
      [1, 1]
    );
    const sent = await admin.call('POST', `/drafts/${draft.id}/send`, {
      revision: draft.revision,
    });
    const bill = sent.order || sent;
    assert.equal(bill.subtotalCents, 129901);
    await cancel(bill);
    const link = await admin.call(
        'POST',
        '/guest-links',
        { name: 'Combo guest test', kind: 'kiosk' },
        201
      ),
      token = link.path.split('/').at(-1);
    const publicMenu = await admin.call('GET', `/guest/${token}`);
    assert.equal(
      publicMenu.items.find((i) => i.id === offer.id).mealOptions.combo.choices
        .length,
      2
    );
    const guest = await admin.call(
      'POST',
      `/guest/${token}/orders`,
      { clientKey: randomUUID(), items: [selection] },
      201
    );
    const accepted = await admin.call(
      'POST',
      `/guest-requests/${guest.id}/accept`,
      {}
    );
    const id = accepted.orderId || accepted.order?.id || accepted.id;
    const guestOrder = await admin.call('GET', `/orders/${id}`);
    assert.equal(guestOrder.subtotalCents, 129901);
    assert.ok(guestOrder.items.some((i) => i.isComplimentary));
    await cancel(guestOrder);
  });
  await test('Normal dishes can offer required free choices and retain their ordinary price', async () => {
    await admin.call(
      'PUT',
      `/menu-items/${b.id}/options`,
      options({
        combo: null,
        complimentary: { count: 1, required: true, choices: [cf] },
      })
    );
    await admin.call(
      'POST',
      '/orders',
      request([{ menuItemId: b.id, quantity: 1 }]),
      400
    );
    const normal = await create([
      {
        menuItemId: b.id,
        quantity: 2,
        complimentaryChoices: [{ choiceId: cf.id, quantity: 1 }],
      },
    ]);
    assert.equal(normal.subtotalCents, 160000);
    assert.equal(normal.items.find((i) => i.isComplimentary).quantity, 2);
    await cancel(normal);
    assert.equal(await stock(), 100);
  });
}
