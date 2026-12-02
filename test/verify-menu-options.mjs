import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function verifyMenuOptions({ test, admin, kitchen, stock, menu }) {
  let configured, bill, held, baseline;
  const original = (await admin.call('GET', '/bootstrap')).menuItems.find(
    (m) => m.id === menu.id
  );
  const ingredientId = original.recipe[0].inventoryId;
  const config = {
    shortCode: 'OPTIONS_TEST',
    servicePrices: { takeaway: 13000 },
    variants: [
      {
        name: 'Large',
        priceCents: 14000,
        available: true,
        servicePrices: { takeaway: 15000 },
        recipe: [{ inventoryId: ingredientId, quantity: 4 }],
      },
      {
        name: 'Small',
        priceCents: 8000,
        available: true,
        servicePrices: {},
        recipe: null,
      },
    ],
    addOns: [
      {
        name: 'Extra',
        priceCents: 2000,
        available: true,
        recipe: [{ inventoryId: ingredientId, quantity: 1 }],
      },
    ],
  };
  const payloadOf = (item) => ({
    shortCode: item.shortCode,
    servicePrices: item.servicePrices,
    variants: item.variants,
    addOns: item.addOns,
  });
  await test('Menu choices require management permission and validate option names and prices', async () => {
    await kitchen.call('PUT', `/menu-items/${menu.id}/options`, config, 403);
    await admin.call(
      'PUT',
      `/menu-items/${menu.id}/options`,
      { ...config, variants: [...config.variants, config.variants[0]] },
      400
    );
    configured = await admin.call(
      'PUT',
      `/menu-items/${menu.id}/options`,
      config
    );
    assert.equal(configured.shortCode, 'OPTIONS_TEST');
    assert.equal(configured.variants.length, 2);
    const other = await admin.call(
      'POST',
      '/menu-items',
      {
        categoryId: original.categoryId,
        name: 'Duplicate shortcode check',
        description: '',
        priceCents: 1,
        isVeg: true,
        available: true,
        emoji: '🍚',
        recipe: [],
      },
      201
    );
    await admin.call(
      'PUT',
      `/menu-items/${other.id}/options`,
      {
        shortCode: 'options_test',
        servicePrices: {},
        variants: [],
        addOns: [],
      },
      409
    );
    await admin.call('DELETE', `/menu-items/${other.id}`);
  });
  await test('Selected variant service price and additive recipes are authoritative and replay safe', async () => {
    baseline = await stock();
    const item = {
      menuItemId: menu.id,
      quantity: 2,
      variantId: configured.variants.find((variant) => variant.name === 'Large')
        .id,
      addOnIds: [configured.addOns[0].id],
    };
    const input = {
      type: 'takeaway',
      items: [item],
      idempotencyKey: randomUUID(),
    };
    bill = await admin.call('POST', '/orders', input, 201);
    assert.equal(bill.items[0].unitPriceCents, 17000);
    assert.equal(bill.items[0].variant.name, 'Large');
    assert.equal(bill.items[0].addOns[0].name, 'Extra');
    assert.equal(bill.subtotalCents, 34000);
    assert.equal(
      bill.kotTickets[0].items[0].name,
      `${original.name} (Large, Extra)`
    );
    assert.equal(await stock(), baseline - 10);
    assert.equal((await admin.call('POST', '/orders', input, 200)).id, bill.id);
    await admin.call(
      'POST',
      '/orders',
      {
        ...input,
        items: [
          {
            ...item,
            variantId: configured.variants.find(
              (variant) => variant.name === 'Small'
            ).id,
          },
        ],
      },
      409
    );
    await admin.call(
      'POST',
      '/orders',
      {
        ...input,
        idempotencyKey: randomUUID(),
        items: [
          {
            ...item,
            addOnIds: [configured.addOns[0].id, configured.addOns[0].id],
          },
        ],
      },
      400
    );
    await admin.call(
      'POST',
      '/orders',
      {
        ...input,
        idempotencyKey: randomUUID(),
        items: [{ ...item, variantId: randomUUID() }],
      },
      400
    );
    assert.equal(await stock(), baseline - 10);
  });
  await test('Held choices persist without stock and menu edits cannot rewrite issued bills or cancellation stock', async () => {
    held = await admin.call(
      'POST',
      '/drafts',
      {
        type: 'takeaway',
        items: [
          {
            menuItemId: menu.id,
            quantity: 1,
            variantId: configured.variants.find(
              (variant) => variant.name === 'Small'
            ).id,
            addOnIds: [configured.addOns[0].id],
          },
        ],
        idempotencyKey: randomUUID(),
      },
      201
    );
    assert.equal(
      held.items[0].variantId,
      configured.variants.find((variant) => variant.name === 'Small').id
    );
    assert.equal(await stock(), baseline - 10);
    configured = await admin.call('PUT', `/menu-items/${menu.id}/options`, {
      ...payloadOf(configured),
      variants: configured.variants.map((v) => ({
        ...v,
        priceCents: v.priceCents + 500,
        recipe:
          v.name === 'Large'
            ? [{ inventoryId: ingredientId, quantity: 6 }]
            : null,
      })),
      addOns: configured.addOns.map((a) => ({
        ...a,
        priceCents: 2500,
        recipe: [{ inventoryId: ingredientId, quantity: 3 }],
      })),
    });
    const old = await admin.call('GET', `/orders/${bill.id}`);
    assert.equal(old.items[0].unitPriceCents, 17000);
    assert.equal(old.items[0].addOns[0].priceCents, 2000);
    await admin.call('POST', `/orders/${bill.id}/cancel`, {
      reason: 'Recipe snapshot restoration',
    });
    assert.equal(await stock(), baseline);
  });
  await test('Draft send revalidates choice prices and inherited recipes; appended choices make only one KOT', async () => {
    const sent = await admin.call('POST', `/drafts/${held.id}/send`, {
      revision: held.revision,
    });
    assert.equal(sent.items[0].unitPriceCents, 11000);
    assert.equal(await stock(), baseline - original.recipe[0].quantity - 3);
    const input = {
      items: [{ menuItemId: menu.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    };
    const appended = await admin.call(
      'POST',
      `/orders/${sent.id}/items`,
      input
    );
    assert.ok(
      appended.items.some(
        (i) => i.variant === null && i.unitPriceCents === 13000
      )
    );
    assert.equal(appended.kotTickets.length, 2);
    assert.equal(
      (await admin.call('POST', `/orders/${sent.id}/items`, input)).kotTickets
        .length,
      2
    );
    await admin.call('POST', `/orders/${sent.id}/cancel`, {
      reason: 'Choice integration cleanup',
    });
    assert.equal(await stock(), baseline);
  });
  await test('Unavailable or removed choices reject sending safely while issued snapshots remain readable', async () => {
    configured = await admin.call('PUT', `/menu-items/${menu.id}/options`, {
      ...payloadOf(configured),
      variants: configured.variants.map((v) => ({ ...v, available: false })),
    });
    await admin.call(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: [
          {
            menuItemId: menu.id,
            quantity: 1,
            variantId: configured.variants.find(
              (variant) => variant.name === 'Large'
            ).id,
          },
        ],
        idempotencyKey: randomUUID(),
      },
      409
    );
    await admin.call('PUT', `/menu-items/${menu.id}/options`, {
      shortCode: original.shortCode,
      servicePrices: original.servicePrices,
      variants: [],
      addOns: [],
    });
    assert.equal(
      (await admin.call('GET', `/orders/${bill.id}`)).items[0].variant.name,
      'Large'
    );
    assert.equal(await stock(), baseline);
  });
}
