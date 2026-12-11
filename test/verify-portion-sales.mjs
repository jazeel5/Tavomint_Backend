import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyPortionSales({
  test,
  admin,
  kitchen,
  appPool,
  baseUrl,
}) {
  assert.match(
    (await appPool.query('SELECT current_database() AS name')).rows[0].name,
    /^poss_test_/
  );
  const suffix = randomUUID().slice(0, 8);
  const category = await admin.call(
    'POST',
    '/categories',
    { name: `Portion test ${suffix}`, color: '#557744' },
    201
  );
  const body = (name) => ({
    name,
    categoryId: category.id,
    priceCents: 10000,
    description: '',
    isVeg: false,
    available: true,
    emoji: '🍗',
    recipe: [],
  });
  const dish = await admin.call(
    'POST',
    '/menu-items',
    body(`Chicken Mandi ${suffix}`),
    201
  );
  const drink = await admin.call(
    'POST',
    '/menu-items',
    body(`Drink ${suffix}`),
    201
  );
  const options = (variants, mealOptions) => ({
    shortCode: null,
    servicePrices: {},
    variants,
    addOns: [],
    ...(mealOptions ? { mealOptions } : {}),
  });
  const variants = ['Qtr', 'Half', 'Full', 'Quarter', 'Standard'].map(
    (name) => ({
      name,
      priceCents: 10000,
      available: true,
      servicePrices: {},
      recipe: null,
    })
  );
  const configured = await admin.call(
    'PUT',
    `/menu-items/${dish.id}/options`,
    options(variants)
  );
  const drinkConfig = await admin.call(
    'PUT',
    `/menu-items/${drink.id}/options`,
    options([
      { name: '750 ml', priceCents: 4500, available: true, recipe: null },
    ])
  );
  const line = (name, quantity = 1) => ({
    menuItemId: dish.id,
    variantId: configured.variants.find((v) => v.name === name).id,
    quantity,
  });
  const create = (items, type = 'takeaway') =>
    admin.call(
      'POST',
      '/orders',
      { type, items, idempotencyKey: randomUUID() },
      201
    );
  const pay = async (order, at = '2033-01-05T12:00:00Z') => {
    const paid = await admin.call('POST', `/orders/${order.id}/pay`, {
      payments: [{ method: 'cash', amountCents: order.totalCents }],
    });
    await appPool.query('UPDATE orders SET settled_at=$1 WHERE id=$2', [
      at,
      order.id,
    ]);
    return paid;
  };
  const query = `from=2033-01-05&to=2033-01-06&categoryId=${category.id}`;
  const read = (extra = '') =>
    admin.call('GET', `/reports/portion-sales?${query}${extra}`);
  const dishRow = (r) => r.items.find((i) => i.menuItemId === dish.id);

  await test('Portion sales converts 20 quarters to 5 full and 16 halves to 8 full, leaving other sizes unconverted', async () => {
    await pay(
      await create([
        line('Qtr', 20),
        line('Half', 16),
        line('Full', 3),
        line('Quarter', 4),
        line('Standard', 2),
        {
          menuItemId: drink.id,
          variantId: drinkConfig.variants[0].id,
          quantity: 5,
        },
      ])
    );
    const r = await read();
    assert.equal(r.summary.qtrQuantity, 24);
    assert.equal(r.summary.halfQuantity, 16);
    assert.equal(r.summary.fullQuantity, 3);
    assert.equal(r.summary.fullEquivalent, 17);
    assert.equal(r.summary.unconvertedQuantity, 7);
    assert.equal(r.summary.ordersCount, 1);
    assert.deepEqual(dishRow(r).unconvertedPortions, [
      { name: 'Standard', quantity: 2 },
    ]);
    assert.deepEqual(
      r.items.find((i) => i.menuItemId === drink.id).unconvertedPortions,
      [{ name: '750 ml', quantity: 5 }]
    );
    assert.equal(r.basis, 'paid');
  });

  await test('Unpaid, cancelled, refunded and removed portions never inflate paid portion sales', async () => {
    await create([line('Full', 20)]);
    const cancelled = await create([line('Full', 20)]);
    await admin.call('POST', `/orders/${cancelled.id}/cancel`, {
      reason: 'Portion report test',
    });
    const refunded = await pay(await create([line('Full', 20)]));
    await admin.call('POST', `/orders/${refunded.id}/refund`, {
      reason: 'Portion report test',
    });
    const order = await create([line('Full', 20), line('Half', 1)]);
    const amended = await admin.call(
      'POST',
      `/orders/${order.id}/amend-items`,
      {
        expectedUpdatedAt: order.updatedAt,
        idempotencyKey: randomUUID(),
        reason: 'Portion report removal',
        removals: [
          {
            itemId: order.items.find((i) => i.quantity === 20).id,
            restoreStock: false,
          },
        ],
        additions: [],
      }
    );
    await pay(amended);
    const r = await read();
    assert.equal(r.summary.fullEquivalent, 17.5);
    assert.equal(r.summary.fullQuantity, 3);
    assert.equal(r.summary.ordersCount, 2);
  });

  await test('Combo sales count actual full dishes once and keep complimentary dishes outside sold equivalents', async () => {
    const offer = await admin.call(
      'POST',
      '/menu-items',
      body(`Two full combo ${suffix}`),
      201
    );
    const full = {
      id: randomUUID(),
      menuItemId: dish.id,
      variantId: line('Full').variantId,
    };
    const free = {
      id: randomUUID(),
      menuItemId: dish.id,
      variantId: line('Half').variantId,
    };
    await admin.call(
      'PUT',
      `/menu-items/${offer.id}/options`,
      options([], {
        combo: { count: 2, choices: [full] },
        complimentary: { count: 1, required: false, choices: [free] },
      })
    );
    await pay(
      await create([
        {
          menuItemId: offer.id,
          quantity: 2,
          comboChoices: [{ choiceId: full.id, quantity: 2 }],
          complimentaryChoices: [{ choiceId: free.id, quantity: 1 }],
        },
      ])
    );
    const r = await read();
    assert.equal(r.summary.fullEquivalent, 21.5);
    assert.equal(r.summary.fullQuantity, 7);
    assert.equal(r.summary.halfQuantity, 17);
    assert.equal(r.summary.complimentaryQuantity, 2);
    assert.equal(dishRow(r).complimentaryQuantity, 2);
    assert.equal(
      r.items.find((i) => i.menuItemId === offer.id).fullEquivalent,
      0
    );
  });

  await test('Portion reports retain saved size names after menu edits and honour India settlement date/service filters', async () => {
    await pay(
      await create([line('Half', 2)], 'delivery'),
      '2033-01-05T18:30:00Z'
    );
    await admin.call(
      'PUT',
      `/menu-items/${dish.id}`,
      body(`Renamed Mandi ${suffix}`)
    );
    await admin.call(
      'PUT',
      `/menu-items/${dish.id}/options`,
      options(
        configured.variants.map((v) => ({
          id: v.id,
          name: v.name === 'Qtr' ? 'Small' : v.name,
          priceCents: v.priceCents,
          available: true,
          recipe: null,
          servicePrices: {},
        }))
      )
    );
    const r = await read(`&q=${encodeURIComponent(dish.name)}`);
    assert.equal(r.summary.qtrQuantity, 24);
    assert.equal(r.summary.fullEquivalent, 22.5);
    assert.equal(r.items[0].itemName, `Renamed Mandi ${suffix}`);
    assert.ok(r.items[0].historicalNames.includes(dish.name));
    const midnight = await admin.call(
      'GET',
      `/reports/portion-sales?from=2033-01-06&to=2033-01-06&categoryId=${category.id}`
    );
    assert.equal(midnight.summary.fullEquivalent, 1);
    assert.equal(
      (await read('&serviceType=delivery')).summary.fullEquivalent,
      1
    );
    assert.equal((await read('&q=%25')).summary.fullEquivalent, 0);
  });

  await test('Split and merged bills count moved lines once and missing size snapshots are never inferred from dish names', async () => {
    const before = await read();
    const unspecified = await admin.call(
      'POST',
      '/menu-items',
      body(`Full chicken without size ${suffix}`),
      201
    );
    await pay(await create([{ menuItemId: unspecified.id, quantity: 4 }]));
    const original = await create([line('Full', 2), line('Half', 2)]);
    const split = await admin.call('POST', `/orders/${original.id}/split`, {
      itemIds: [original.items.find((i) => i.variant.name === 'Half').id],
      reason: 'Portion sales split',
      idempotencyKey: randomUUID(),
    });
    await pay(split.source);
    await pay(split.split);
    const target = await create([line('Full', 3)]);
    const source = await create([line('Full', 4)]);
    const merged = await admin.call('POST', `/orders/${target.id}/merge`, {
      sourceOrderIds: [source.id],
      reason: 'Portion sales merge',
      idempotencyKey: randomUUID(),
    });
    await pay(merged.target);
    const report = await read();
    assert.equal(
      report.summary.fullEquivalent,
      before.summary.fullEquivalent + 10
    );
    assert.equal(
      report.summary.unconvertedQuantity,
      before.summary.unconvertedQuantity + 4
    );
    assert.equal(report.summary.ordersCount, before.summary.ordersCount + 4);
    assert.deepEqual(
      report.items.find((i) => i.menuItemId === unspecified.id)
        .unconvertedPortions,
      [{ name: 'No portion recorded', quantity: 4 }]
    );
    await admin.call('DELETE', `/menu-items/${dish.id}`);
    assert.equal(
      dishRow(await read()).fullEquivalent,
      dishRow(report).fullEquivalent
    );
  });

  await test('Portion pagination retains totals, CSV exports all rows, and unauthorized roles are denied', async () => {
    const first = await read('&pageSize=1&page=1');
    const second = await read('&pageSize=1&page=2');
    assert.deepEqual(first.summary, second.summary);
    assert.notEqual(first.items[0].menuItemId, second.items[0].menuItemId);
    const cookie = [...admin.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const result = await fetch(
      `${baseUrl}/api/reports/portion-sales.csv?${query}&pageSize=1`,
      { headers: { Cookie: cookie } }
    );
    assert.equal(result.status, 200);
    const csv = await result.text();
    assert.ok(csv.includes(drink.name));
    assert.ok(csv.includes(`Renamed Mandi ${suffix}`));
    assert.ok(csv.includes('Total full-equivalent sold'));
    await kitchen.call('GET', '/reports/portion-sales', undefined, 403);
    await kitchen.call('GET', '/reports/portion-sales.csv', undefined, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/reports/portion-sales`)).status,
      401
    );
    await admin.call(
      'GET',
      '/reports/portion-sales?from=2033-02-30&to=2033-03-01',
      undefined,
      400
    );
  });
}
