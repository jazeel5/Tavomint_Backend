export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
export function assert(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
}
export function calculateTotals(items, discountCents, taxRateBps) {
  assert(
    Number.isInteger(discountCents) && discountCents >= 0,
    400,
    'Discount must be a non-negative integer in paise.'
  );
  assert(
    Number.isInteger(taxRateBps) && taxRateBps >= 0 && taxRateBps <= 10000,
    400,
    'Invalid tax rate.'
  );
  const subtotalCents = items.reduce((sum, item) => {
    assert(
      Number.isInteger(item.quantity) &&
        item.quantity > 0 &&
        item.quantity <= 99,
      400,
      'Item quantity must be between 1 and 99.'
    );
    assert(
      Number.isInteger(item.unitPriceCents) && item.unitPriceCents >= 0,
      400,
      'Item price must be integer paise.'
    );
    return sum + item.quantity * item.unitPriceCents;
  }, 0);
  assert(
    Number.isSafeInteger(subtotalCents) && subtotalCents <= 2147483647,
    400,
    'Order subtotal is too large.'
  );
  assert(
    discountCents <= subtotalCents,
    400,
    'Discount cannot exceed the subtotal.'
  );
  const taxCents = Math.round(
    ((subtotalCents - discountCents) * taxRateBps) / 10000
  );
  const totalCents = subtotalCents - discountCents + taxCents;
  assert(
    Number.isSafeInteger(totalCents) && totalCents <= 2147483647,
    400,
    'Order total is too large.'
  );
  return { subtotalCents, discountCents, taxCents, totalCents };
}
export function manualDiscountCents(subtotalCents, input = {}) {
  const {
    discountType = 'amount',
    discountPercentBps = 0,
    discountCents = 0,
  } = input;
  assert(
    ['amount', 'percent'].includes(discountType),
    400,
    'Invalid discount type.'
  );
  assert(
    Number.isSafeInteger(discountPercentBps) &&
      discountPercentBps >= 0 &&
      discountPercentBps <= 10000,
    400,
    'Discount percentage must be between 0 and 100 with at most two decimal places.'
  );
  assert(
    Number.isSafeInteger(discountCents) && discountCents >= 0,
    400,
    'Discount must be a non-negative integer in paise.'
  );
  assert(
    discountType === 'percent' ? discountCents === 0 : discountPercentBps === 0,
    400,
    'Provide either a discount amount or a percentage.'
  );
  return discountType === 'percent'
    ? Math.round((subtotalCents * discountPercentBps) / 10000)
    : discountCents;
}
// Round only after every discount and tax adjustment has been applied. A bill's
// persisted policy, rather than today's setting, controls all later amendments.
export function applyRoundOff(totals, roundOffEnabled = false) {
  assert(
    typeof roundOffEnabled === 'boolean',
    400,
    'Invalid round-off setting.'
  );
  const beforeRoundOff =
    totals.subtotalCents - totals.discountCents + totals.taxCents;
  const totalCents = roundOffEnabled
    ? Math.round(beforeRoundOff / 100) * 100
    : beforeRoundOff;
  assert(
    Number.isSafeInteger(totalCents) &&
      totalCents >= 0 &&
      totalCents <= 2147483647,
    400,
    'Order total is too large.'
  );
  return {
    ...totals,
    totalCents,
    roundOffCents: totalCents - beforeRoundOff,
    roundOffEnabled,
  };
}
export function calculateBillTotals(
  items,
  discount,
  taxRateBps,
  { roundOffEnabled = false, taxAdjustmentCents = 0 } = {}
) {
  const subtotal = calculateTotals(items, 0, 0).subtotalCents;
  const discountCents = manualDiscountCents(subtotal, discount);
  const totals = calculateTotals(items, discountCents, taxRateBps);
  assert(
    Number.isSafeInteger(taxAdjustmentCents) &&
      totals.taxCents + taxAdjustmentCents >= 0,
    400,
    'The adjusted tax is outside the supported range.'
  );
  return applyRoundOff(
    {
      ...totals,
      taxCents: totals.taxCents + taxAdjustmentCents,
      taxAdjustmentCents,
    },
    roundOffEnabled
  );
}
export function orderDiscount(order) {
  return {
    discountType: order.discount_type || 'amount',
    discountPercentBps: order.discount_percent_bps || 0,
    discountCents: order.discount_type === 'percent' ? 0 : order.discount_cents,
  };
}
export function assertStatusTransition(current, next) {
  assert(
    (current === 'open' && next === 'preparing') ||
      (current === 'preparing' && next === 'ready'),
    409,
    `Cannot move an order from ${current} to ${next}.`
  );
}
export function quantityMilli(value) {
  return Math.round(Number(value) * 1000);
}
export function assertPayments(payments, totalCents) {
  assert(
    Array.isArray(payments) && payments.length >= 1 && payments.length <= 10,
    400,
    'Provide 1 to 10 payments.'
  );
  assert(
    payments.every(
      (p) =>
        ['cash', 'card', 'upi', 'bank'].includes(p.method) &&
        Number.isSafeInteger(p.amountCents) &&
        p.amountCents >= 0
    ),
    400,
    'Invalid payment.'
  );
  assert(
    totalCents === 0
      ? payments.length === 1 && payments[0].amountCents === 0
      : payments.every((p) => p.amountCents > 0),
    400,
    'Payment amounts must be positive unless the bill is zero.'
  );
  assert(
    payments.reduce((sum, p) => sum + p.amountCents, 0) === totalCents,
    400,
    'Payment amounts must equal the bill total exactly.'
  );
}
