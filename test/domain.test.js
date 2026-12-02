import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateTotals,
  assertStatusTransition,
  assertPayments,
  quantityMilli,
} from '../src/shared/domain.js';
import { schemas } from '../src/shared/validation.js';
test('integer paise math applies discount before tax and rounds half up', () => {
  assert.deepEqual(
    calculateTotals([{ quantity: 3, unitPriceCents: 101 }], 13, 500),
    { subtotalCents: 303, discountCents: 13, taxCents: 15, totalCents: 305 }
  );
});
test('reject invalid and overflowing amounts instead of allowing corrupted bills', () => {
  assert.throws(
    () =>
      calculateTotals(
        [{ quantity: 99, unitPriceCents: 30000000 }],
        2970000000,
        0
      ),
    /subtotal is too large/
  );
  assert.throws(
    () => calculateTotals([{ quantity: 1, unitPriceCents: 100 }], 101, 500),
    /Discount/
  );
  assert.throws(
    () => calculateTotals([{ quantity: 1.5, unitPriceCents: 100 }], 0, 500),
    /quantity/
  );
  assert.throws(
    () =>
      calculateTotals([{ quantity: 99, unitPriceCents: 999999999 }], 0, 500),
    /too large/
  );
  assert.throws(
    () => calculateTotals([{ quantity: 1, unitPriceCents: 1.5 }], 0, 500),
    /price/
  );
});
test('kitchen state transitions must move exactly one stage forward', () => {
  assert.doesNotThrow(() => assertStatusTransition('open', 'preparing'));
  assert.doesNotThrow(() => assertStatusTransition('preparing', 'ready'));
  for (const [from, to] of [
    ['open', 'ready'],
    ['ready', 'preparing'],
    ['completed', 'ready'],
    ['cancelled', 'preparing'],
  ])
    assert.throws(() => assertStatusTransition(from, to), /Cannot move/);
});
test('split payments must exactly settle the bill and cannot contain negative values', () => {
  assert.doesNotThrow(() =>
    assertPayments(
      [
        { method: 'cash', amountCents: 200 },
        { method: 'upi', amountCents: 300 },
      ],
      500
    )
  );
  assert.throws(
    () => assertPayments([{ method: 'cash', amountCents: 499 }], 500),
    /exactly/
  );
  assert.throws(
    () =>
      assertPayments(
        [
          { method: 'cash', amountCents: -10 },
          { method: 'upi', amountCents: 510 },
        ],
        500
      ),
    /Invalid/
  );
  assert.throws(
    () =>
      assertPayments(
        [
          { method: 'cash', amountCents: 500 },
          { method: 'upi', amountCents: 0 },
        ],
        500
      ),
    /positive/
  );
  assert.doesNotThrow(() =>
    assertPayments([{ method: 'cash', amountCents: 0 }], 0)
  );
});
test('stock decimal units convert without accumulating float error', () => {
  assert.equal(quantityMilli('0.125') * 3, 375);
  assert.equal(quantityMilli('1.000') - quantityMilli('0.333') * 3, 1);
});
test('orders reject forged totals, empty items, invalid quantities and inconsistent tables', () => {
  const valid = {
    type: 'takeaway',
    discountCents: 0,
    items: [
      { menuItemId: '11111111-1111-4111-8111-111111111111', quantity: 1 },
    ],
    idempotencyKey: '22222222-2222-4222-8222-222222222222',
  };
  assert.equal(schemas.order.safeParse(valid).success, true);
  for (const input of [
    { ...valid, totalCents: 1 },
    { ...valid, items: [] },
    { ...valid, type: 'dine_in' },
    { ...valid, tableId: '11111111-1111-4111-8111-111111111111' },
    { ...valid, items: [{ ...valid.items[0], quantity: -1 }] },
  ])
    assert.equal(schemas.order.safeParse(input).success, false);
});
test('adjustments require explanation and supported precision', () => {
  assert.equal(
    schemas.adjustment.safeParse({ quantity: -0.125, reason: 'Daily wastage' })
      .success,
    true
  );
  for (const input of [
    { quantity: 0, reason: 'none' },
    { quantity: 0.0001, reason: 'counted' },
    { quantity: 1, reason: '' },
  ])
    assert.equal(schemas.adjustment.safeParse(input).success, false);
});
test('bcrypt passwords reject UTF-8 content beyond the 72-byte bound', () => {
  const base = { name: 'Owner', email: 'owner@example.com', role: 'admin' };
  assert.equal(
    schemas.staff.safeParse({ ...base, password: 'a-long-safe-password' })
      .success,
    true
  );
  assert.equal(
    schemas.staff.safeParse({ ...base, password: '🦊'.repeat(20) }).success,
    false
  );
  assert.equal(
    schemas.login.safeParse({
      email: base.email,
      password: 'a'.repeat(72) + 'ignored-suffix',
    }).success,
    false
  );
  assert.equal(
    schemas.password.safeParse({
      currentPassword: 'previous-password',
      newPassword: '界'.repeat(25),
    }).success,
    false
  );
});
