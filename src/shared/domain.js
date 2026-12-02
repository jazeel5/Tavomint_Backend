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
