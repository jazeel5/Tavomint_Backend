import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resetTables,
  preservedTables,
  assertResetClassification,
  resetFingerprint,
  signResetReview,
  verifyResetReview,
} from '../src/modules/admin/data-reset.js';

test('Reset classification fails closed for unknown or missing tables', () => {
  assertResetClassification([...resetTables, ...preservedTables]);
  assert.equal(
    new Set([...resetTables, ...preservedTables]).size,
    resetTables.length + preservedTables.length
  );
  assert.throws(() =>
    assertResetClassification([
      ...resetTables,
      ...preservedTables,
      'new_business_table',
    ])
  );
  assert.throws(() => assertResetClassification(resetTables));
  for (const name of [
    'users',
    'employees',
    'menu_items',
    'categories',
    'menu_item_options',
    'recipes',
    'menu_option_recipes',
  ])
    assert.ok(!resetTables.includes(name));
});
test('Deletion review is signed, expiring and bound to the administrator session', () => {
  const secret = 'unit-test-only';
  const value = {
    userId: 'admin',
    sessionVersion: 3,
    expiresAt: 1000,
    fingerprint: 'hash',
  };
  const token = signResetReview(value, secret);
  assert.deepEqual(verifyResetReview(token, secret, 'admin', 3, 999), value);
  for (const [candidate, userId, version, now] of [
    [token + 'x', 'admin', 3, 999],
    [token, 'other', 3, 999],
    [token, 'admin', 4, 999],
    [token, 'admin', 3, 1000],
    ['bad', 'admin', 3, 999],
  ])
    assert.throws(() =>
      verifyResetReview(candidate, secret, userId, version, now)
    );
});
test('Data changes and prior resets invalidate the deletion review, authentication activity does not', () => {
  const counts = Object.fromEntries(resetTables.map((table) => [table, 0]));
  const fingerprint = resetFingerprint(counts, null);
  assert.equal(
    resetFingerprint({ ...counts, audit_log: 2 }, null),
    fingerprint
  );
  assert.notEqual(
    resetFingerprint({ ...counts, orders: 1 }, null),
    fingerprint
  );
  assert.notEqual(resetFingerprint(counts, 'previous-reset'), fingerprint);
});
