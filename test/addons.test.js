import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ||=
  'postgresql://test:test@127.0.0.1:1/poss_unit_only';
const { loyaltyCredit, loyaltyReverseEarn, loyaltyEarnedPoints, addonSchemas } =
  await import('../src/modules/addons/addons.routes.js');

test('loyalty earning uses whole ₹100 units of the settled total', () => {
  assert.equal(loyaltyEarnedPoints(9999), 0);
  assert.equal(loyaltyEarnedPoints(10000), 1);
  assert.equal(loyaltyEarnedPoints(29999), 2);
  assert.equal(loyaltyEarnedPoints(0), 0);
});

test('refund reward reversal never makes available points negative', () => {
  assert.deepEqual(loyaltyReverseEarn(8, 0, 5), { balance: 3, debt: 0 });
  assert.deepEqual(loyaltyReverseEarn(2, 0, 5), { balance: 0, debt: 3 });
  assert.deepEqual(loyaltyReverseEarn(0, 3, 4), { balance: 0, debt: 7 });
});

test('new rewards and returned redemptions clear reversal debt before becoming available', () => {
  assert.deepEqual(loyaltyCredit(0, 5, 2), { balance: 0, debt: 3 });
  assert.deepEqual(loyaltyCredit(0, 5, 5), { balance: 0, debt: 0 });
  assert.deepEqual(loyaltyCredit(0, 5, 8), { balance: 3, debt: 0 });
  assert.deepEqual(loyaltyCredit(2, 0, 8), { balance: 10, debt: 0 });
});

test('refunding an order with redeemed rewards restores spend then removes earnings', () => {
  const restored = loyaltyCredit(0, 0, 10);
  const reversed = loyaltyReverseEarn(restored.balance, restored.debt, 4);
  assert.deepEqual(reversed, { balance: 6, debt: 0 });
  const existingDebt = loyaltyCredit(0, 3, 10);
  assert.deepEqual(
    loyaltyReverseEarn(existingDebt.balance, existingDebt.debt, 9),
    { balance: 0, debt: 2 }
  );
});

test('loyalty schema rejects fractional, negative and excessive redemptions', () => {
  for (const points of [-1, 0, 1.5, 21474837])
    assert.equal(addonSchemas.redeem.safeParse({ points }).success, false);
  assert.deepEqual(addonSchemas.redeem.parse({ points: 12 }), { points: 12 });
  assert.equal(
    addonSchemas.redeem.safeParse({ points: 12, totalCents: 1 }).success,
    false
  );
  assert.throws(() => loyaltyCredit(2147483647, 0, 1));
});

test('feedback requires a real reference, integer rating and retry key', () => {
  const customerId = '54b2c790-bd76-4ec1-b1a1-833144e9e1d0';
  const idempotencyKey = '80af5af0-70f7-4905-b4a7-018b594a56a1';
  assert.equal(
    addonSchemas.feedback.safeParse({ rating: 4, idempotencyKey }).success,
    false
  );
  assert.equal(
    addonSchemas.feedback.safeParse({ customerId, rating: 6, idempotencyKey })
      .success,
    false
  );
  assert.equal(
    addonSchemas.feedback.safeParse({ customerId, rating: 2.5, idempotencyKey })
      .success,
    false
  );
  assert.equal(
    addonSchemas.feedback.safeParse({ customerId, rating: 4 }).success,
    false
  );
  assert.equal(
    addonSchemas.feedback.parse({
      customerId,
      rating: 4,
      notes: ' Helpful staff ',
      idempotencyKey,
    }).notes,
    'Helpful staff'
  );
});
