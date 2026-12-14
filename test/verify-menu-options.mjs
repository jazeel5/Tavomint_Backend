import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function verifyMenuOptions({ test, admin, kitchen, stock, menu }) {
  let configured, bill, held, baseline, legacyHeld, guestLink, guestToken;
  const original = (await admin.call('GET', '/bootstrap')).menuItems.find(
    (m) => m.id === menu.id
  );
  const ingredientId = original.recipe[0].inventoryId;
  const config = {
    shortCode: 'OPTIONS_TEST',
    servicePrices: { takeaway: 13000 },
    variants: [
      {
        name: 'Full',
        priceCents: 14000,
        available: true,
        servicePrices: { takeaway: 15000 },
        recipe: [{ inventoryId: ingredientId, quantity: 4 }],
      },
      {
        name: 'Qtr',
        priceCents: 8000,
        available: true,
        servicePrices: {},
        recipe: null,
      },
      {
        name: 'Half',
        priceCents: 11000,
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
  await test('Menu codes can be created, edited, cleared and searched without a prefix', async () => {
    const details = {
      categoryId: original.categoryId,
      name: 'Custom code check',
      priceCents: 10000,
      isVeg: false,
      available: true,
      emoji: '🍽️',
      recipe: [],
    };
    const custom = await admin.call(
      'POST',
      '/menu-items',
      {
        ...details,
        shortCode: 'cb',
      },
      201
    );
    assert.equal(custom.shortCode, 'cb');
    const edited = await admin.call('PUT', `/menu-items/${custom.id}`, {
      ...details,
      shortCode: ' am ',
    });
    assert.equal(edited.shortCode, 'am');
    assert.equal(edited.itemNumber, custom.itemNumber);
    const legacyEdit = await admin.call(
      'PUT',
      `/menu-items/${custom.id}`,
      details
    );
    assert.equal(
      legacyEdit.shortCode,
      'am',
      'Omitting the field must preserve the saved code'
    );
    const duplicate = await admin.call(
      'POST',
      '/menu-items',
      {
        ...details,
        shortCode: 'AM',
      },
      409
    );
    assert.match(duplicate.error.message, /menu code is already used/);
    const other = await admin.call('POST', '/menu-items', details, 201);
    assert.equal(other.shortCode, null, 'New items must not generate a code');
    await admin.call(
      'PUT',
      `/menu-items/${other.id}`,
      {
        ...details,
        shortCode: 'AM',
      },
      409
    );
    const optionsEdit = await admin.call(
      'PUT',
      `/menu-items/${custom.id}/options`,
      {
        shortCode: 'cb/Full',
        servicePrices: {},
        variants: [],
        addOns: [],
      }
    );
    assert.equal(optionsEdit.shortCode, 'cb/Full');
    const reloaded = (await admin.call('GET', '/bootstrap')).menuItems.find(
      (m) => m.id === custom.id
    );
    assert.equal(reloaded.shortCode, 'cb/Full');
    const cleared = await admin.call('PUT', `/menu-items/${custom.id}`, {
      ...details,
      shortCode: '',
    });
    assert.equal(cleared.shortCode, null);
    assert.equal(cleared.itemNumber, custom.itemNumber);
    await admin.call('DELETE', `/menu-items/${custom.id}`);
    await admin.call('DELETE', `/menu-items/${other.id}`);
  });
  await test('Menu choices require management permission and validate option names and prices', async () => {
    // A saved order from before sizes were added must require reselection when
    // sent, while remaining readable for the cashier to repair it.
    legacyHeld = await admin.call(
      'POST',
      '/drafts',
      {
        type: 'takeaway',
        items: [{ menuItemId: menu.id, quantity: 1 }],
        idempotencyKey: randomUUID(),
      },
      201
    );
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
    assert.ok(Number.isInteger(original.itemNumber) && original.itemNumber > 0);
    assert.equal(configured.itemNumber, original.itemNumber);
    assert.equal(configured.variants.length, 3);
    assert.equal(configured.requiresVariant, true);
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
  await test('Sized dishes cannot bypass portion selection through orders, drafts, legacy draft send, or the guest API', async () => {
    const before = await stock();
    const missing = {
      type: 'takeaway',
      items: [{ menuItemId: menu.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    };
    for (const path of ['/orders', '/drafts']) {
      const failure = await admin.call('POST', path, missing, 400);
      assert.equal(
        failure.error.message,
        `Choose a size for ${original.name}.`
      );
    }
    await admin.call(
      'POST',
      `/drafts/${legacyHeld.id}/send`,
      { revision: legacyHeld.revision },
      400
    );
    assert.equal(
      (await admin.call('GET', `/drafts/${legacyHeld.id}`)).status,
      'held'
    );
    const repaired = await admin.call('PUT', `/drafts/${legacyHeld.id}`, {
      type: 'takeaway',
      revision: legacyHeld.revision,
      items: [
        {
          menuItemId: menu.id,
          quantity: 1,
          variantId: configured.variants[0].id,
        },
      ],
    });
    await admin.call('DELETE', `/drafts/${legacyHeld.id}`, {
      revision: repaired.revision,
    });
    guestLink = await admin.call(
      'POST',
      '/guest-links',
      { name: 'Required size check', kind: 'kiosk' },
      201
    );
    guestToken = guestLink.path.split('/').at(-1);
    const publicMenu = await admin.call('GET', `/guest/${guestToken}`);
    assert.equal(
      publicMenu.items.find((item) => item.id === menu.id).requiresVariant,
      true
    );
    await admin.call(
      'POST',
      `/guest/${guestToken}/orders`,
      { clientKey: randomUUID(), items: missing.items },
      400
    );
    const request = await admin.call(
      'POST',
      `/guest/${guestToken}/orders`,
      {
        clientKey: randomUUID(),
        items: [
          {
            menuItemId: menu.id,
            quantity: 1,
            variantId: configured.variants[0].id,
          },
        ],
      },
      201
    );
    const pending = (await admin.call('GET', '/guest-requests')).find(
      (row) => row.id === request.id
    );
    assert.equal(
      pending.items[0].name,
      `${original.name} (${configured.variants[0].name})`
    );
    await admin.call('POST', `/guest-requests/${request.id}/reject`, {
      reason: 'Size validation test complete',
    });
    assert.equal(await stock(), before);
  });
  await test('Selected variant service price and additive recipes are authoritative and replay safe', async () => {
    baseline = await stock();
    const item = {
      menuItemId: menu.id,
      quantity: 2,
      variantId: configured.variants.find((variant) => variant.name === 'Full')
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
    assert.equal(bill.items[0].variant.name, 'Full');
    assert.equal(bill.items[0].addOns[0].name, 'Extra');
    assert.equal(bill.subtotalCents, 34000);
    assert.equal(
      bill.kotTickets[0].items[0].name,
      `${original.name} (Full, Extra)`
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
              (variant) => variant.name === 'Qtr'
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
  await test('KOT previews always retain the selected Qtr, Half, or Full size', async () => {
    const before = await stock();
    for (const variant of configured.variants) {
      const order = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          items: [{ menuItemId: menu.id, quantity: 1, variantId: variant.id }],
          idempotencyKey: randomUUID(),
        },
        201
      );
      const expectedName = `${original.name} (${variant.name})`;
      assert.equal(order.kotTickets[0].items[0].name, expectedName);
      const preview = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId: order.kotTickets[0].id,
      });
      assert.ok(preview.html.includes(expectedName));
      await admin.call('POST', `/orders/${order.id}/cancel`, {
        reason: 'Portion preview verification',
      });
    }
    assert.equal(await stock(), before);
  });
  await test('Appending or replacing an item without its size cannot change the bill, KOTs, or ingredients', async () => {
    const before = await admin.call('GET', `/orders/${bill.id}`);
    const input = {
      items: [{ menuItemId: menu.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    };
    await admin.call('POST', `/orders/${bill.id}/items`, input, 400);
    await admin.call(
      'POST',
      `/orders/${bill.id}/amend-items`,
      {
        expectedUpdatedAt: before.updatedAt,
        idempotencyKey: randomUUID(),
        removals: [{ itemId: before.items[0].id, restoreStock: true }],
        additions: input.items,
        reason: 'Missing replacement size',
      },
      400
    );
    const after = await admin.call('GET', `/orders/${bill.id}`);
    assert.deepEqual(after.items, before.items);
    assert.deepEqual(after.kotTickets, before.kotTickets);
    assert.equal(after.totalCents, before.totalCents);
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
              (variant) => variant.name === 'Qtr'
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
      configured.variants.find((variant) => variant.name === 'Qtr').id
    );
    assert.equal(await stock(), baseline - 10);
    await admin.call(
      'PUT',
      `/drafts/${held.id}`,
      {
        type: 'takeaway',
        revision: held.revision,
        items: [{ menuItemId: menu.id, quantity: 1 }],
      },
      400
    );
    assert.equal(
      (await admin.call('GET', `/drafts/${held.id}`)).revision,
      held.revision
    );
    configured = await admin.call('PUT', `/menu-items/${menu.id}/options`, {
      ...payloadOf(configured),
      variants: configured.variants.map((v) => ({
        ...v,
        priceCents: v.priceCents + 500,
        recipe:
          v.name === 'Full'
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
      items: [
        {
          menuItemId: menu.id,
          quantity: 1,
          variantId: configured.variants.find(
            (variant) => variant.name === 'Qtr'
          ).id,
        },
      ],
      idempotencyKey: randomUUID(),
    };
    const appended = await admin.call(
      'POST',
      `/orders/${sent.id}/items`,
      input
    );
    assert.ok(
      appended.items.some(
        (i) => i.variant?.name === 'Qtr' && i.unitPriceCents === 8500
      )
    );
    assert.equal(appended.kotTickets.length, 2);
    assert.equal(
      appended.kotTickets.at(-1).items[0].name,
      `${original.name} (Qtr)`
    );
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
    const publicMenu = await admin.call('GET', `/guest/${guestToken}`);
    const publicItem = publicMenu.items.find((item) => item.id === menu.id);
    assert.equal(publicItem.requiresVariant, true);
    assert.deepEqual(publicItem.variants, []);
    await admin.call(
      'POST',
      `/guest/${guestToken}/orders`,
      {
        clientKey: randomUUID(),
        items: [{ menuItemId: menu.id, quantity: 1 }],
      },
      400
    );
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
              (variant) => variant.name === 'Full'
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
      'Full'
    );
    const oldTicket = await admin.call('POST', '/printing/preview', {
      kind: 'kot',
      sourceId: bill.kotTickets[0].id,
    });
    assert.ok(
      oldTicket.html.includes(`${original.name} (Full, Extra)`),
      'Reprinting retains the issued size after menu options are removed.'
    );
    assert.equal(await stock(), baseline);
    await admin.call('POST', `/guest-links/${guestLink.id}/deactivate`, {});
  });
}
