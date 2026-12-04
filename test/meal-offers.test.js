import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  allocateMealPrice,
  expandMealSelection,
} from '../src/modules/orders/meal-offers.js';
import { mealOptionsSchema, schemas } from '../src/shared/validation.js';
import {
  defaultPrintConfig,
  mergePrintConfigUpdate,
} from '../src/modules/printing/print-config.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';
import { requestHash } from '../src/modules/orders/order.service.js';
test('meal allocation conserves paise at every supported count', () => {
  for (let count = 1; count <= 10; count++)
    for (const total of [0, 1, 129900, 220001]) {
      const parts = allocateMealPrice(total, count);
      assert.equal(
        parts.reduce((a, b) => a + b, 0),
        total
      );
      assert.ok(parts.every((n) => Number.isSafeInteger(n) && n >= 0));
      assert.ok(Math.max(...parts) - Math.min(...parts) <= 1);
    }
});
test('offer selection cannot strand complimentary dishes when moving or removing lines', () => {
  const lines = [
    { id: 'a', meal_snapshot: { id: 'offer' } },
    { id: 'b', meal_snapshot: { id: 'offer' } },
    { id: 'c' },
  ];
  assert.deepEqual(expandMealSelection(lines, ['b']).sort(), ['a', 'b']);
  assert.deepEqual(expandMealSelection(lines, ['c']), ['c']);
});
test('meal inputs reject price injection, duplicate picks, excess and invalid quantities', () => {
  const id = randomUUID(),
    choiceId = randomUUID();
  const base = {
    type: 'takeaway',
    idempotencyKey: randomUUID(),
    items: [{ menuItemId: id, quantity: 1 }],
  };
  for (const picks of [
    [{ choiceId, quantity: 0 }],
    [{ choiceId, quantity: 11 }],
    [
      { choiceId, quantity: 1 },
      { choiceId, quantity: 1 },
    ],
    [{ choiceId, quantity: 1, priceCents: 0 }],
  ])
    assert.equal(
      schemas.order.safeParse({
        ...base,
        items: [{ ...base.items[0], comboChoices: picks }],
      }).success,
      false
    );
  assert.equal(
    mealOptionsSchema.safeParse({
      combo: { count: 2, choices: [] },
      complimentary: null,
    }).success,
    false
  );
  assert.equal(
    requestHash(schemas.order.parse(base)),
    requestHash({
      ...schemas.order.parse(base),
      items: [
        {
          ...schemas.order.parse(base).items[0],
          comboChoices: [],
          complimentaryChoices: [],
        },
      ],
    })
  );
});
test('complimentary printing defaults to KOT on, bill off and old clients preserve switches', () => {
  assert.equal(defaultPrintConfig.kot.showComplimentary, true);
  assert.equal(defaultPrintConfig.receipt.showComplimentary, false);
  const previous = structuredClone(defaultPrintConfig);
  previous.kot.showComplimentary = false;
  previous.receipt.showComplimentary = true;
  const legacy = structuredClone(defaultPrintConfig);
  delete legacy.kot.showComplimentary;
  delete legacy.receipt.showComplimentary;
  const updated = mergePrintConfigUpdate(legacy, previous);
  assert.equal(updated.kot.showComplimentary, false);
  assert.equal(updated.receipt.showComplimentary, true);
  for (const kind of ['kot', 'receipt'])
    for (const enabled of [false, true]) {
      const document = samplePrintDocument(kind);
      document.items.push({
        id: 'free',
        name: 'Free dessert sentinel',
        quantity: 1,
        unitPriceCents: 0,
        totalCents: 0,
        isComplimentary: true,
      });
      const html = renderPrintDocument({
        kind,
        document,
        config: {
          ...defaultPrintConfig,
          [kind]: { ...defaultPrintConfig[kind], showComplimentary: enabled },
        },
      });
      assert.equal(html.includes('Free dessert sentinel'), enabled);
      assert.ok(html.includes('Chicken biryani'));
    }
});

test('bill prints one offer price with actual dishes underneath and keeps optional free dishes separate', () => {
  const document = samplePrintDocument('receipt');
  const meal = {
    id: 'offer',
    name: 'Any 2 Full Mandi',
    quantity: 1,
    isCombo: true,
  };
  document.items = [
    {
      id: 'a',
      name: 'Chicken (Full)',
      quantity: 1,
      unitPriceCents: 64950,
      totalCents: 64950,
      meal,
    },
    {
      id: 'b',
      name: 'Alfahm (Full)',
      quantity: 1,
      unitPriceCents: 64950,
      totalCents: 64950,
      meal,
    },
    {
      id: 'c',
      name: 'Cream Kunafa',
      quantity: 1,
      unitPriceCents: 0,
      totalCents: 0,
      meal,
      isComplimentary: true,
    },
  ];
  const html = renderPrintDocument({
    kind: 'receipt',
    document,
    config: defaultPrintConfig,
  });
  assert.equal(html.split('Any 2 Full Mandi').length - 1, 1);
  assert.ok(html.includes('1,299.00'));
  assert.ok(!html.includes('649.50'));
  assert.ok(!html.includes('Cream Kunafa'));
  assert.ok(html.includes('Chicken (Full)') && html.includes('Alfahm (Full)'));
});
