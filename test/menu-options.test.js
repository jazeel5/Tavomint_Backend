import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  prepareItems,
  requestHash,
} from '../src/modules/orders/order.service.js';
import { schemas, menuOptionsSchema } from '../src/shared/validation.js';
import {
  getMenu,
  getPublicMenu,
} from '../src/modules/catalog/catalog.repository.js';
const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
];
const [menuId, variantId, addonId, ingredientId] = ids;
function mock({
  inherit = false,
  available = true,
  foreign = false,
  variants = true,
} = {}) {
  return {
    async query(sql) {
      if (sql.includes('FROM menu_items'))
        return {
          rows: [
            {
              id: menuId,
              meal_options: { combo: null, complimentary: null },
              mealOptions: { combo: null, complimentary: null },
              name: 'Rice',
              price_cents: 10000,
              available: true,
              archived: false,
              service_prices: { takeaway: 12000 },
            },
          ],
        };
      if (sql.includes('FROM menu_item_options'))
        return {
          rows: [
            ...(variants
              ? [
                  {
                    id: variantId,
                    menu_item_id: menuId,
                    kind: 'variant',
                    name: 'Large',
                    price_cents: 15000,
                    available,
                    service_prices: { delivery: 16000 },
                    inherit_recipe: inherit,
                  },
                ]
              : []),
            {
              id: addonId,
              menu_item_id: foreign ? ingredientId : menuId,
              kind: 'add_on',
              name: 'Extra',
              price_cents: 2000,
              available: true,
            },
          ],
        };
      if (sql.includes('FROM menu_option_recipes'))
        return {
          rows: [
            {
              option_id: variantId,
              inventory_id: ingredientId,
              quantity: '4.125',
            },
            {
              option_id: addonId,
              inventory_id: ingredientId,
              quantity: '0.375',
            },
          ],
        };
      if (sql.includes('FROM recipes'))
        return {
          rows: [
            {
              menu_item_id: menuId,
              inventory_id: ingredientId,
              quantity: '2.000',
            },
          ],
        };
      throw Error(sql);
    },
  };
}
test('service prices and variant replacement recipes combine add-ons in one stock snapshot', async () => {
  const result = await prepareItems(
    mock(),
    [{ menuItemId: menuId, quantity: 2, variantId, addOnIds: [addonId] }],
    'delivery'
  );
  assert.equal(result.items[0].unitPriceCents, 18000);
  assert.equal(result.items[0].name, 'Rice (Large, Extra)');
  assert.equal(result.items[0].variant.priceCents, 16000);
  assert.deepEqual(result.items[0].stock, [
    { inventoryId: ingredientId, quantity: 9 },
  ]);
  assert.equal(result.quantities.get(ingredientId), 9000);
});
test('inherited variant recipe keeps base ingredients while variant price ignores base service price', async () => {
  const result = await prepareItems(
    mock({ inherit: true }),
    [{ menuItemId: menuId, quantity: 1, variantId, addOnIds: [addonId] }],
    'takeaway'
  );
  assert.equal(result.items[0].unitPriceCents, 17000);
  assert.equal(result.quantities.get(ingredientId), 2375);
});
test('a sized dish requires a size even when every size is unavailable; unsized dishes retain base pricing', async () => {
  for (const available of [true, false]) {
    await assert.rejects(
      () =>
        prepareItems(mock({ available }), [
          { menuItemId: menuId, quantity: 1 },
        ]),
      (error) =>
        error.status === 400 && error.message === 'Choose a size for Rice.'
    );
  }
  const result = await prepareItems(
    mock({ variants: false }),
    [{ menuItemId: menuId, quantity: 1, addOnIds: [addonId] }],
    'takeaway'
  );
  assert.equal(result.items[0].unitPriceCents, 14000);
  assert.equal(result.items[0].variant, null);
  assert.equal(result.items[0].name, 'Rice (Extra)');
  assert.equal(result.quantities.get(ingredientId), 2375);
});
test('public menu keeps the size requirement when all unavailable variants are filtered out', async () => {
  const catalogue = await getMenu(mock());
  assert.equal(catalogue[0].requiresVariant, true);
  const publicMenu = await getPublicMenu(mock({ available: false }));
  assert.equal(publicMenu[0].requiresVariant, true);
  assert.deepEqual(publicMenu[0].variants, []);
  assert.equal(
    (await getPublicMenu(mock({ variants: false })))[0].requiresVariant,
    false
  );
});
test('unavailable and foreign options fail before stock or orders are written', async () => {
  await assert.rejects(
    () =>
      prepareItems(mock({ available: false }), [
        { menuItemId: menuId, quantity: 1, variantId },
      ]),
    /unavailable/
  );
  await assert.rejects(
    () =>
      prepareItems(mock({ foreign: true }), [
        { menuItemId: menuId, quantity: 1, variantId, addOnIds: [addonId] },
      ]),
    /does not belong/
  );
});
test('choice validation rejects duplicate extras and price injection; empty choices retain legacy replay hash', () => {
  const original = {
    type: 'takeaway',
    notes: '',
    discountCents: 0,
    items: [{ menuItemId: menuId, quantity: 1, notes: '' }],
    idempotencyKey: menuId,
  };
  const withOptions = schemas.order.parse(original);
  assert.equal(
    requestHash(withOptions),
    createHash('sha256').update(JSON.stringify(original)).digest('hex')
  );
  assert.equal(
    requestHash(withOptions),
    requestHash({
      ...withOptions,
      items: [{ ...withOptions.items[0], variantId: null, addOnIds: [] }],
    })
  );
  assert.equal(
    schemas.order.safeParse({
      ...original,
      items: [
        { menuItemId: menuId, quantity: 1, addOnIds: [addonId, addonId] },
      ],
    }).success,
    false
  );
  assert.equal(
    schemas.order.safeParse({
      ...original,
      items: [
        { menuItemId: menuId, quantity: 1, variantId, basePriceCents: 1 },
      ],
    }).success,
    false
  );
  assert.deepEqual(
    schemas.append.parse({
      items: [
        {
          menuItemId: menuId,
          quantity: 1,
          addOnIds: [variantId, addonId].reverse(),
        },
      ],
    }).items[0].addOnIds,
    [variantId, addonId].sort()
  );
});
test('menu configuration requires unique option names, inventory rows and supported prices', () => {
  const base = {
    shortCode: ' rice_1 ',
    servicePrices: { takeaway: 10000 },
    variants: [
      { name: 'Large', priceCents: 12000, available: true, recipe: null },
    ],
    addOns: [],
  };
  assert.equal(menuOptionsSchema.parse(base).shortCode, 'rice_1');
  for (const changed of [
    {
      ...base,
      variants: [...base.variants, { ...base.variants[0], name: 'large' }],
    },
    { ...base, servicePrices: { takeaway: 1.1 } },
    {
      ...base,
      addOns: [
        {
          name: 'Extra',
          priceCents: 10,
          available: true,
          recipe: [
            { inventoryId: ingredientId, quantity: 1 },
            { inventoryId: ingredientId, quantity: 2 },
          ],
        },
      ],
    },
  ])
    assert.equal(menuOptionsSchema.safeParse(changed).success, false);
});

test('menu codes are user-defined and preserve case in both item editors', () => {
  const item = {
    categoryId: menuId,
    name: 'Chicken biriyani',
    priceCents: 15000,
    isVeg: false,
    available: true,
    emoji: '🍽️',
  };
  const options = { servicePrices: {}, variants: [], addOns: [] };
  for (const [input, expected] of [
    ['cb', 'cb'],
    [' am ', 'am'],
    ['CB/Full', 'CB/Full'],
    ['Meal 1', 'Meal 1'],
    ['10', '10'],
    ['', null],
    ['   ', null],
    [null, null],
  ]) {
    assert.equal(
      schemas.menu.parse({ ...item, shortCode: input }).shortCode,
      expected
    );
    assert.equal(
      menuOptionsSchema.parse({ ...options, shortCode: input }).shortCode,
      expected
    );
  }
  assert.equal(schemas.menu.parse(item).shortCode, undefined);
  for (const shortCode of ['a'.repeat(25), 'cb\nam', 'cb\u0000am']) {
    assert.equal(schemas.menu.safeParse({ ...item, shortCode }).success, false);
    assert.equal(
      menuOptionsSchema.safeParse({ ...options, shortCode }).success,
      false
    );
  }
});
