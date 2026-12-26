import test from 'node:test';
import assert from 'node:assert/strict';
import { schemas } from '../src/shared/validation.js';
import {
  amendmentTotals,
  totalsAfterItemChange,
} from '../src/modules/orders/amendment.service.js';

const uuid = 'f1dbbc28-874c-4cf2-a85b-0e0fef95d0e0';
const base = {
  idempotencyKey: uuid,
  expectedUpdatedAt: '2026-12-02T12:00:00.000Z',
  additions: [{ menuItemId: uuid, quantity: 1 }],
};
test('item edits validate the taxed total after applying the discount', () => {
  const order = {
    discount_type: 'percent',
    discount_percent_bps: 5000,
    tax_rate_bps: 1000,
  };
  const items = [{ quantity: 20, unitPriceCents: 100000000 }];
  assert.equal(amendmentTotals(order, items).totalCents, 1100000000);
  assert.throws(
    () => amendmentTotals({ ...order, discount_percent_bps: 0 }, items),
    /total is too large/
  );
});

test('appending to a coupon order recalculates the capped redemption unless split or merged', async () => {
  const order = {
    id: uuid,
    coupon_code: 'TEN',
    discount_cents: 1000,
    tax_rate_bps: 500,
    round_off_enabled: true,
  };
  const items = [{ quantity: 2, unitPriceCents: 10000 }];
  const terms = {
    kind: 'percent',
    value: 1000,
    minSubtotalCents: 0,
    maxDiscountCents: 1500,
  };
  let linked = false;
  const db = {
    async query(sql, params) {
      assert.deepEqual(params, [uuid]);
      if (sql.startsWith('SELECT terms FROM coupon_redemptions'))
        return { rows: [{ terms }] };
      assert.match(sql, /^SELECT 1 FROM order_bill_links/);
      return { rowCount: Number(linked) };
    },
  };
  const totals = await totalsAfterItemChange(db, order, items);
  assert.equal(totals.discountCents, 1500);
  assert.equal(totals.taxCents, 925);
  assert.equal(totals.totalCents, 19400);
  linked = true;
  assert.equal(
    (await totalsAfterItemChange(db, order, items)).discountCents,
    1000
  );
});

test('item amendments require a fresh version, stable retry key and explicit removal decisions', () => {
  const valid = schemas.amendItems.parse(base);
  assert.deepEqual(valid.removals, []);
  assert.equal(valid.additions[0].notes, '');
  for (const patch of [
    { idempotencyKey: undefined },
    { expectedUpdatedAt: 'yesterday' },
    { expectedUpdatedAt: undefined },
    { additions: [] },
    { removals: [{ itemId: uuid, restoreStock: true }], reason: '  ' },
    { removals: [{ itemId: uuid }], reason: 'Removed' },
    {
      removals: [
        { itemId: uuid, restoreStock: false },
        { itemId: uuid, restoreStock: true },
      ],
      reason: 'Duplicate',
    },
    {
      removals: [{ itemId: uuid, restoreStock: true, quantity: 1 }],
      reason: 'Partial',
    },
    { additions: [{ menuItemId: uuid, quantity: 1, unitPriceCents: 1 }] },
  ])
    assert.equal(
      schemas.amendItems.safeParse({ ...base, ...patch }).success,
      false
    );
});
test('amendments conserve fixed discounts, bound loyalty and recalculate original coupon terms', () => {
  const order = {
    discount_cents: 100,
    tax_rate_bps: 500,
    tax_adjustment_cents: 1,
  };
  assert.deepEqual(
    amendmentTotals(order, [{ quantity: 2, unitPriceCents: 1000 }]),
    {
      subtotalCents: 2000,
      discountCents: 100,
      taxCents: 96,
      totalCents: 1996,
      taxAdjustmentCents: 1,
      roundOffCents: 0,
      roundOffEnabled: false,
    }
  );
  assert.deepEqual(
    amendmentTotals(order, [{ quantity: 1, unitPriceCents: 1000 }], {
      hasRemovals: true,
    }),
    {
      subtotalCents: 1000,
      discountCents: 100,
      taxCents: 45,
      totalCents: 945,
      taxAdjustmentCents: 0,
      roundOffCents: 0,
      roundOffEnabled: false,
    }
  );
  assert.throws(
    () => amendmentTotals(order, [{ quantity: 1, unitPriceCents: 50 }]),
    /existing discount/
  );
  assert.throws(
    () =>
      amendmentTotals({ ...order, loyalty_points_redeemed: 1 }, [
        { quantity: 1, unitPriceCents: 50 },
      ]),
    /loyalty/
  );
  const terms = {
    kind: 'percent',
    value: 1000,
    minSubtotalCents: 1500,
    maxDiscountCents: 250,
  };
  assert.equal(
    amendmentTotals(order, [{ quantity: 2, unitPriceCents: 1000 }], {
      couponTerms: terms,
      hasRemovals: true,
    }).discountCents,
    200
  );
  assert.equal(
    amendmentTotals(order, [{ quantity: 4, unitPriceCents: 1000 }], {
      couponTerms: terms,
    }).discountCents,
    250
  );
  assert.throws(
    () =>
      amendmentTotals(order, [{ quantity: 1, unitPriceCents: 1000 }], {
        couponTerms: terms,
      }),
    /coupon minimum/
  );
});
