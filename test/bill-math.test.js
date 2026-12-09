import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateSplitFinancials,
  combineBillFinancials,
  preserveTaxAdjustment,
} from '../src/modules/orders/bill-math.js';
import { calculateTotals } from '../src/shared/domain.js';
test('whole-line split preserves every paise of discount, tax and grand total', () => {
  for (const subtotal of [0, 1, 3, 101, 9999, 1500000000])
    for (const discount of [0, Math.floor(subtotal / 3), subtotal])
      for (const selected of [0, Math.floor(subtotal / 2), subtotal]) {
        const tax = Math.round(((subtotal - discount) * 500) / 10000),
          order = {
            subtotal_cents: subtotal,
            discount_cents: discount,
            tax_cents: tax,
            total_cents: subtotal - discount + tax,
            tax_rate_bps: 500,
          };
        const { source, split } = allocateSplitFinancials(order, selected);
        for (const [camel, snake] of [
          ['subtotalCents', 'subtotal_cents'],
          ['discountCents', 'discount_cents'],
          ['taxCents', 'tax_cents'],
          ['totalCents', 'total_cents'],
        ])
          assert.equal(source[camel] + split[camel], order[snake]);
        assert.ok(
          source.discountCents <= source.subtotalCents &&
            split.discountCents <= split.subtotalCents
        );
        assert.ok(source.taxCents >= 0 && split.taxCents >= 0);
      }
});
test('split tax residual is preserved when a descendant bill receives more items', () => {
  const order = {
    subtotal_cents: 30,
    discount_cents: 0,
    tax_cents: 2,
    total_cents: 32,
    tax_rate_bps: 500,
  };
  const { source, split } = allocateSplitFinancials(order, 10);
  assert.equal(source.taxCents + split.taxCents, 2);
  assert.equal(split.taxAdjustmentCents, 0);
  const appended = preserveTaxAdjustment(
    calculateTotals(
      [
        { quantity: 1, unitPriceCents: source.subtotalCents },
        { quantity: 1, unitPriceCents: 100 },
      ],
      source.discountCents,
      500
    ),
    source.taxAdjustmentCents
  );
  assert.equal(
    appended.taxCents,
    Math.round(120 * 0.05) + source.taxAdjustmentCents
  );
});
test('merging preserves existing rounded tax and rejects different tax-rate bills', () => {
  const first = {
    subtotal_cents: 10,
    discount_cents: 0,
    tax_cents: 1,
    total_cents: 11,
    tax_rate_bps: 500,
  };
  const combined = combineBillFinancials([first, first]);
  assert.deepEqual(combined, {
    subtotalCents: 20,
    discountCents: 0,
    taxCents: 2,
    totalCents: 22,
    taxAdjustmentCents: 1,
    discountType: 'amount',
    discountPercentBps: 0,
    roundOffCents: 0,
    roundOffEnabled: false,
  });
  assert.throws(
    () => combineBillFinancials([first, { ...first, tax_rate_bps: 1800 }]),
    /different tax rates/
  );
  assert.throws(
    () => combineBillFinancials([{ ...first, total_cents: 2147483647 }, first]),
    /too large/
  );
});
