import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateBillTotals,
  assertPayments,
  orderDiscount,
} from '../src/shared/domain.js';
import { schemas } from '../src/shared/validation.js';
import { requestHash } from '../src/modules/orders/order.service.js';
import { amendmentTotals } from '../src/modules/orders/amendment.service.js';
import {
  allocateSplitFinancials,
  combineBillFinancials,
  preserveTaxAdjustment,
} from '../src/modules/orders/bill-math.js';

const line = (value) => [{ quantity: 1, unitPriceCents: value }];
const percent = (value) => ({
  discountType: 'percent',
  discountPercentBps: value,
});
const uuid = '11111111-1111-4111-8111-111111111111';
test('manual percent discounts round paise half up before tax, with hundredth-percent precision', () => {
  assert.deepEqual(
    calculateBillTotals(line(10000), percent(1234), 500, {
      roundOffEnabled: true,
    }),
    {
      subtotalCents: 10000,
      discountCents: 1234,
      taxCents: 438,
      taxAdjustmentCents: 0,
      totalCents: 9200,
      roundOffCents: -4,
      roundOffEnabled: true,
    }
  );
  assert.equal(
    calculateBillTotals(line(1), percent(5000), 500).discountCents,
    1
  );
  assert.equal(
    calculateBillTotals(line(303), percent(1250), 500).totalCents,
    278
  );
  assert.equal(
    calculateBillTotals(line(303), percent(10000), 10000, {
      roundOffEnabled: true,
    }).totalCents,
    0
  );
  assert.equal(calculateBillTotals(line(0), percent(9999), 500).totalCents, 0);
});
test('nearest-rupee rounding handles both signs, exact halves and zero, and settlement uses rounded payable', () => {
  for (const [before, after, adjustment] of [
    [0, 0, 0],
    [49, 0, -49],
    [50, 100, 50],
    [99, 100, 1],
    [100, 100, 0],
    [149, 100, -49],
    [150, 200, 50],
  ]) {
    const value = calculateBillTotals(line(before), {}, 0, {
      roundOffEnabled: true,
    });
    assert.equal(value.totalCents, after);
    assert.equal(value.roundOffCents, adjustment);
    assert.doesNotThrow(() =>
      assertPayments([{ method: 'cash', amountCents: after }], value.totalCents)
    );
    if (before !== after)
      assert.throws(() =>
        assertPayments([{ method: 'cash', amountCents: before }], after)
      );
  }
  const taxed = calculateBillTotals(line(1000), {}, 500, {
    roundOffEnabled: true,
  });
  assert.equal(taxed.taxCents, 50);
  assert.equal(taxed.totalCents, 1100);
  assert.equal(taxed.roundOffCents, 50);
  const adjusted = preserveTaxAdjustment(
    calculateBillTotals(line(149), {}, 0, { roundOffEnabled: true }),
    1
  );
  assert.equal(adjusted.totalCents, 200);
  assert.equal(adjusted.roundOffCents, 50);
});
test('old bills keep paise totals and percentage amendments recompute against the changed subtotal', () => {
  const old = {
    discount_cents: 10,
    tax_rate_bps: 500,
    tax_adjustment_cents: 0,
  };
  const legacy = amendmentTotals(old, line(1000));
  assert.equal(legacy.totalCents, 1040);
  assert.equal(legacy.roundOffCents, 0);
  const order = {
    ...old,
    discount_type: 'percent',
    discount_percent_bps: 1250,
    discount_cents: 125,
    round_off_enabled: true,
  };
  for (const subtotal of [303, 1000, 2000]) {
    const value = amendmentTotals(order, line(subtotal), { hasRemovals: true });
    assert.equal(value.discountCents, Math.round(subtotal * 0.125));
    assert.equal(value.totalCents % 100, 0);
    assert.equal(
      value.totalCents,
      value.subtotalCents -
        value.discountCents +
        value.taxCents +
        value.roundOffCents
    );
  }
  assert.equal(
    calculateBillTotals(line(2000), orderDiscount(order), 500, {
      roundOffEnabled: true,
    }).discountCents,
    250
  );
});
test('invalid percentage, mixed modes, coupon combinations and forged round-off are rejected', () => {
  const order = {
    type: 'takeaway',
    items: [{ menuItemId: uuid, quantity: 1 }],
    idempotencyKey: uuid,
  };
  for (const patch of [
    { discountType: 'wrong' },
    percent(-1),
    percent(10001),
    percent(1.5),
    { ...percent(1250), discountCents: 50 },
    { discountPercentBps: 100 },
    { ...percent(100), couponCode: 'OFFER' },
    { ...percent(0), couponCode: 'OFFER' },
    { roundOffCents: 1 },
    { roundOffEnabled: false },
  ]) {
    assert.equal(
      schemas.order.safeParse({ ...order, ...patch }).success,
      false,
      JSON.stringify(patch)
    );
    assert.equal(
      schemas.draft.safeParse({ ...order, ...patch }).success,
      false,
      JSON.stringify(patch)
    );
  }
  for (const bad of [-1, 10001, 1.5, NaN, Infinity])
    assert.throws(() => calculateBillTotals(line(100), percent(bad), 500));
  assert.throws(
    () => calculateBillTotals(line(100), { discountCents: 101 }, 500),
    /exceed/
  );
  assert.equal(
    schemas.discount.safeParse({ ...percent(1234), reason: 'Manager offer' })
      .success,
    true
  );
  assert.equal(
    schemas.discount.safeParse({ reason: 'Missing value' }).success,
    false
  );
  assert.equal(
    schemas.discount.safeParse({
      discountType: 'percent',
      reason: 'Missing percentage',
    }).success,
    false
  );
  assert.equal(
    schemas.settings.safeParse({
      restaurantName: 'Cafe',
      address: '',
      phone: '',
      gstNumber: '',
      currency: 'INR',
      taxRateBps: 500,
      roundOffEnabled: 'true',
    }).success,
    false
  );
  const legacy = schemas.order.parse(order);
  const { discountType, discountPercentBps, ...oldPayload } = legacy;
  assert.equal(requestHash(legacy), requestHash(oldPayload));
  assert.notEqual(
    requestHash(legacy),
    requestHash(schemas.order.parse({ ...order, ...percent(1234) }))
  );
});
test('rounding splits preserve base tax and discount while each resulting bill rounds independently', () => {
  const order = {
    subtotal_cents: 300,
    discount_cents: 37,
    tax_cents: 13,
    total_cents: 300,
    tax_rate_bps: 500,
    discount_type: 'percent',
    discount_percent_bps: 1250,
    round_off_enabled: true,
    round_off_cents: 24,
  };
  const { source, split } = allocateSplitFinancials(order, 100);
  for (const [field, stored] of [
    ['subtotalCents', 'subtotal_cents'],
    ['discountCents', 'discount_cents'],
    ['taxCents', 'tax_cents'],
  ])
    assert.equal(source[field] + split[field], order[stored]);
  for (const value of [source, split]) {
    assert.equal(value.totalCents % 100, 0);
    assert.equal(value.discountPercentBps, 1250);
    assert.equal(
      value.totalCents,
      value.subtotalCents -
        value.discountCents +
        value.taxCents +
        value.roundOffCents
    );
  }
  const snake = (value) => ({
    ...order,
    subtotal_cents: value.subtotalCents,
    discount_cents: value.discountCents,
    tax_cents: value.taxCents,
    total_cents: value.totalCents,
    round_off_cents: value.roundOffCents,
  });
  const merged = combineBillFinancials([snake(source), snake(split)]);
  assert.equal(merged.totalCents, order.total_cents);
  assert.equal(merged.roundOffCents, 24);
  assert.equal(merged.discountType, 'percent');
  assert.equal(merged.discountPercentBps, 1250);
  const differentRate = combineBillFinancials([
    snake(source),
    { ...snake(split), discount_percent_bps: 1000 },
  ]);
  assert.equal(differentRate.discountType, 'amount');
  assert.equal(differentRate.discountPercentBps, 0);
  assert.throws(
    () =>
      combineBillFinancials([
        snake(source),
        { ...snake(split), round_off_enabled: false },
      ]),
    /different round-off policies/
  );
});
test('percentage recalculation clears an allocated negative tax residue before adding free items', () => {
  const parent = {
    subtotal_cents: 83,
    discount_cents: 62,
    tax_cents: 1,
    total_cents: 0,
    tax_rate_bps: 500,
    discount_type: 'percent',
    discount_percent_bps: 7500,
    round_off_enabled: true,
  };
  const child = allocateSplitFinancials(parent, 38).split;
  assert.equal(child.taxAdjustmentCents, -1);
  const updated = amendmentTotals(
    {
      ...parent,
      subtotal_cents: 38,
      discount_cents: child.discountCents,
      tax_adjustment_cents: child.taxAdjustmentCents,
    },
    [...line(38), ...line(0)]
  );
  assert.equal(updated.discountCents, 29);
  assert.equal(updated.taxCents, 0);
  assert.equal(updated.taxAdjustmentCents, 0);
  assert.equal(updated.roundOffCents, -9);
});
