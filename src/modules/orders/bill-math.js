import { assert } from '../../shared/domain.js';
const roundRatio = (value, numerator, denominator) =>
  denominator === 0
    ? 0
    : Number(
        (BigInt(value) * BigInt(numerator) * 2n + BigInt(denominator)) /
          (BigInt(denominator) * 2n)
      );
export function allocateSplitFinancials(order, selectedSubtotalCents) {
  const subtotal = order.subtotal_cents,
    discount = order.discount_cents,
    tax = order.tax_cents,
    rate = order.tax_rate_bps;
  assert(
    [subtotal, discount, tax, rate, selectedSubtotalCents].every(
      Number.isSafeInteger
    ) &&
      selectedSubtotalCents >= 0 &&
      selectedSubtotalCents <= subtotal,
    400,
    'Invalid bill allocation.'
  );
  const childDiscount = roundRatio(discount, selectedSubtotalCents, subtotal);
  const childNet = selectedSubtotalCents - childDiscount,
    parentNet = subtotal - discount;
  const childTax = roundRatio(tax, childNet, parentNet);
  const build = (subtotalCents, discountCents, taxCents) => ({
    subtotalCents,
    discountCents,
    taxCents,
    totalCents: subtotalCents - discountCents + taxCents,
    taxAdjustmentCents:
      taxCents - Math.round(((subtotalCents - discountCents) * rate) / 10000),
  });
  return {
    source: build(
      subtotal - selectedSubtotalCents,
      discount - childDiscount,
      tax - childTax
    ),
    split: build(selectedSubtotalCents, childDiscount, childTax),
  };
}
export function combineBillFinancials(orders) {
  assert(orders.length >= 2, 400, 'Choose at least two bills to merge.');
  assert(
    orders.every((o) => o.tax_rate_bps === orders[0].tax_rate_bps),
    409,
    'Bills with different tax rates cannot be merged.'
  );
  const totals = orders.reduce(
    (sum, o) => ({
      subtotalCents: sum.subtotalCents + o.subtotal_cents,
      discountCents: sum.discountCents + o.discount_cents,
      taxCents: sum.taxCents + o.tax_cents,
      totalCents: sum.totalCents + o.total_cents,
    }),
    { subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 }
  );
  assert(
    Object.values(totals).every(
      (value) =>
        Number.isSafeInteger(value) && value >= 0 && value <= 2147483647
    ),
    400,
    'The merged bill is too large.'
  );
  return {
    ...totals,
    taxAdjustmentCents:
      totals.taxCents -
      Math.round(
        ((totals.subtotalCents - totals.discountCents) *
          orders[0].tax_rate_bps) /
          10000
      ),
  };
}
export function preserveTaxAdjustment(totals, adjustment = 0) {
  const taxCents = totals.taxCents + adjustment,
    totalCents = totals.totalCents + adjustment;
  assert(
    taxCents >= 0 &&
      Number.isSafeInteger(totalCents) &&
      totalCents <= 2147483647,
    400,
    'The adjusted tax is outside the supported range.'
  );
  return { ...totals, taxCents, totalCents };
}
