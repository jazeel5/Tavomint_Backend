import test from 'node:test';
import assert from 'node:assert/strict';

// These tests exercise pure functions/schema validation; no socket is opened.
// A dummy URL lets the same suite run before local environment generation.
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:1/unused';
const {
  operationsSchemas,
  purchaseLineTotalCents,
  weightedInventoryCost,
  incrementalReturnValueCents,
  calculateCouponDiscount,
  previewCoupon,
  assertReservationTransition,
} = await import('../src/modules/operations/operations.routes.js');

test('purchase costs use exact milli-unit quantities and round to integer paise', () => {
  assert.equal(purchaseLineTotalCents(0.5, 101), 51);
  assert.equal(purchaseLineTotalCents(0.001, 500), 1);
  assert.equal(purchaseLineTotalCents(1.125, 8000), 9000);
  assert.equal(purchaseLineTotalCents(5, 0), 0);
  for (const quantity of [0, -1, 0.0001, Infinity, NaN])
    assert.throws(() => purchaseLineTotalCents(quantity, 100), /quantity/);
  assert.throws(() => purchaseLineTotalCents(1, 100.5), /cost/);
  assert.throws(() => purchaseLineTotalCents(10000000, 10000000), /too large/);
});

test('receipts update weighted-average unit cost without losing fractional stock', () => {
  assert.equal(weightedInventoryCost('10.000', 10000, '10.000', 20000), 15000);
  assert.equal(weightedInventoryCost('0.000', 0, '0.125', 12345), 12345);
  assert.equal(weightedInventoryCost('0.001', 100, '0.001', 101), 101);
  assert.throws(() => weightedInventoryCost(10, 100, 0, 200), /quantities/);
});

test('repeated fractional returns cannot refund more rounded cost than the purchase line', () => {
  const amounts = [0, 0.001, 0.002].map((previous) =>
    incrementalReturnValueCents(previous, 0.001, 500)
  );
  assert.deepEqual(amounts, [1, 0, 1]);
  assert.equal(
    amounts.reduce((sum, value) => sum + value, 0),
    purchaseLineTotalCents(0.003, 500)
  );
});

test('reservation terminal states cannot be reopened and seating cannot skip booking', () => {
  for (const [from, to] of [
    ['booked', 'seated'],
    ['booked', 'no_show'],
    ['booked', 'cancelled'],
    ['seated', 'completed'],
  ])
    assert.doesNotThrow(() => assertReservationTransition(from, to));
  for (const [from, to] of [
    ['booked', 'completed'],
    ['cancelled', 'booked'],
    ['completed', 'seated'],
    ['no_show', 'booked'],
    ['seated', 'no_show'],
  ])
    assert.throws(() => assertReservationTransition(from, to), /Cannot change/);
});

test('reservation input needs explicit timezone, supported party size, and duration', () => {
  const valid = {
    guestName: 'Guest',
    partySize: 4,
    startAt: '2026-11-16T19:30:00+05:30',
  };
  assert.equal(operationsSchemas.reservation.safeParse(valid).success, true);
  for (const invalid of [
    { ...valid, partySize: 0 },
    { ...valid, startAt: '2026-11-16T19:30' },
    { ...valid, durationMinutes: 5 },
    { ...valid, unexpected: true },
  ])
    assert.equal(
      operationsSchemas.reservation.safeParse(invalid).success,
      false
    );
});

const coupon = {
  active: true,
  kind: 'percent',
  value: 1000,
  minSubtotalCents: 5000,
  maxDiscountCents: 2000,
  startsAt: '2026-11-01T00:00:00Z',
  expiresAt: '2026-12-01T00:00:00Z',
  usageLimit: 10,
  usesCount: 0,
};
const now = new Date('2026-11-15T12:00:00Z');
test('coupon discounts respect percentage, cap, fixed amount, and bill total', () => {
  assert.equal(calculateCouponDiscount(coupon, 10000, now), 1000);
  assert.equal(calculateCouponDiscount(coupon, 50000, now), 2000);
  assert.equal(
    calculateCouponDiscount(
      { ...coupon, kind: 'fixed', value: 10000, maxDiscountCents: null },
      5000,
      now
    ),
    5000
  );
  assert.equal(
    calculateCouponDiscount(
      { ...coupon, value: 3333, maxDiscountCents: null, minSubtotalCents: 0 },
      101,
      now
    ),
    34
  );
});

test('inactive, future, expired, exhausted, and minimum-spend coupons fail', () => {
  assert.throws(
    () => calculateCouponDiscount({ ...coupon, active: false }, 10000, now),
    /inactive/
  );
  assert.throws(
    () =>
      calculateCouponDiscount(coupon, 10000, new Date('2026-10-31T23:59:59Z')),
    /not available/
  );
  assert.throws(
    () => calculateCouponDiscount(coupon, 10000, new Date(coupon.expiresAt)),
    /expired/
  );
  assert.throws(
    () => calculateCouponDiscount({ ...coupon, usesCount: 10 }, 10000, now),
    /usage limit/
  );
  assert.throws(() => calculateCouponDiscount(coupon, 4999, now), /minimum/);
  assert.throws(() => calculateCouponDiscount(coupon, 100.1, now), /subtotal/);
});

test('coupon previews retain terms and explain all checkout restrictions without applying a discount', () => {
  const known = { ...coupon, id: 'coupon-id', code: 'SAVE10' };
  for (const [changes, subtotalCents, reason] of [
    [{ active: false }, 10000, /inactive/],
    [{ startsAt: '2026-11-16T00:00:00Z' }, 10000, /not available/],
    [{ expiresAt: now.toISOString() }, 10000, /expired/],
    [{ usesCount: 10 }, 10000, /usage limit/],
    [{}, 4999, /minimum/],
  ]) {
    const input = { ...known, ...changes };
    const result = previewCoupon(input, subtotalCents, now);
    assert.equal(result.couponId, known.id);
    assert.equal(result.code, known.code);
    assert.equal(result.eligible, false);
    assert.equal(result.discountCents, 0);
    assert.match(result.reason, reason);
    assert.equal(result.minSubtotalCents, input.minSubtotalCents);
    assert.equal(result.maxDiscountCents, input.maxDiscountCents);
    assert.equal(result.startsAt, input.startsAt);
    assert.equal(result.expiresAt, input.expiresAt);
    assert.equal(result.usesCount, input.usesCount);
    assert.equal(result.subtotalCents, subtotalCents);
    assert.equal(result.shortfallCents, Math.max(0, 5000 - subtotalCents));
    assert.throws(
      () => calculateCouponDiscount(input, subtotalCents, now),
      reason
    );
  }
  const eligible = previewCoupon(known, 50000, now);
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.discountCents, 2000);
  assert.equal(eligible.reason, null);
  assert.equal(eligible.shortfallCents, 0);
  assert.deepEqual(known, { ...coupon, id: 'coupon-id', code: 'SAVE10' });
});

test('coupon preview does not hide invalid subtotals or expose unrelated coupon fields', () => {
  for (const subtotalCents of [-1, 0.1, NaN, Infinity, 2147483648])
    assert.throws(
      () => previewCoupon(coupon, subtotalCents, now),
      (error) => error.status === 400
    );
  const result = previewCoupon(
    { ...coupon, internalNote: 'private' },
    5000,
    now
  );
  assert.equal(Object.hasOwn(result, 'internalNote'), false);
});

test('coupon definitions normalize codes and reject invalid rule combinations', () => {
  assert.equal(
    operationsSchemas.coupon.parse({
      code: ' welcome ',
      kind: 'percent',
      value: 1000,
    }).code,
    'WELCOME'
  );
  for (const invalid of [
    { code: 'BAD', kind: 'percent', value: 10001 },
    { code: 'BAD', kind: 'fixed', value: 0 },
    { code: 'BAD', kind: 'fixed', value: 100, usageLimit: 0 },
    {
      code: 'BAD',
      kind: 'fixed',
      value: 100,
      startsAt: '2026-12-01T00:00:00Z',
      expiresAt: '2026-11-01T00:00:00Z',
    },
  ])
    assert.equal(operationsSchemas.coupon.safeParse(invalid).success, false);
});

test('expenses reject invalid calendar dates and require a retry key', () => {
  const valid = {
    incurredOn: '2026-11-15',
    category: 'Utilities',
    method: 'bank',
    amountCents: 10000,
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
  };
  assert.equal(operationsSchemas.expense.safeParse(valid).success, true);
  for (const invalid of [
    { ...valid, incurredOn: '2026-02-30' },
    { ...valid, amountCents: 0 },
    { ...valid, amountCents: 10.5 },
    { ...valid, idempotencyKey: undefined },
  ])
    assert.equal(operationsSchemas.expense.safeParse(invalid).success, false);
});
