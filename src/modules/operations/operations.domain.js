import { assert, HttpError, quantityMilli } from '../../shared/domain.js';
export function purchaseLineTotalCents(value, unitCostCents) {
  assert(
    Number.isFinite(value) &&
      value > 0 &&
      value <= 10000000 &&
      Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6,
    400,
    'Invalid purchase quantity.'
  );
  assert(
    Number.isInteger(unitCostCents) &&
      unitCostCents >= 0 &&
      unitCostCents <= 10000000,
    400,
    'Invalid unit cost.'
  );
  const total =
    (BigInt(quantityMilli(value)) * BigInt(unitCostCents) + 500n) / 1000n;
  assert(total <= 2147483647n, 400, 'Purchase amount is too large.');
  return Number(total);
}

export function weightedInventoryCost(
  previousQuantity,
  previousCost,
  receivedQuantity,
  receivedCost
) {
  const previous = BigInt(quantityMilli(previousQuantity));
  const received = BigInt(quantityMilli(receivedQuantity));
  assert(previous >= 0n && received > 0n, 400, 'Invalid stock quantities.');
  assert(
    Number.isInteger(previousCost) &&
      previousCost >= 0 &&
      Number.isInteger(receivedCost) &&
      receivedCost >= 0,
    400,
    'Invalid stock costs.'
  );
  return Number(
    (previous * BigInt(previousCost) +
      received * BigInt(receivedCost) +
      (previous + received) / 2n) /
      (previous + received)
  );
}

export function incrementalReturnValueCents(
  previousQuantity,
  addedQuantity,
  unitCostCents
) {
  const before = quantityMilli(previousQuantity);
  const added = quantityMilli(addedQuantity);
  assert(before >= 0 && added > 0, 400, 'Invalid return quantity.');
  const previousTotal =
    before === 0 ? 0 : purchaseLineTotalCents(before / 1000, unitCostCents);
  return (
    purchaseLineTotalCents((before + added) / 1000, unitCostCents) -
    previousTotal
  );
}

export function assertReservationTransition(current, next) {
  const allowed = {
    booked: ['booked', 'seated', 'cancelled', 'no_show'],
    seated: ['seated', 'completed', 'cancelled'],
  };
  assert(
    allowed[current]?.includes(next),
    409,
    `Cannot change a ${current} reservation to ${next}.`
  );
}

export function calculateCouponDiscount(
  coupon,
  subtotalCents,
  now = new Date()
) {
  assert(
    Number.isSafeInteger(subtotalCents) &&
      subtotalCents >= 0 &&
      subtotalCents <= 2147483647,
    400,
    'Invalid subtotal.'
  );
  assert(coupon.active, 409, 'This coupon is inactive.');
  assert(
    !coupon.startsAt || now >= new Date(coupon.startsAt),
    409,
    'This coupon is not available yet.'
  );
  assert(
    !coupon.expiresAt || now < new Date(coupon.expiresAt),
    409,
    'This coupon has expired.'
  );
  assert(
    subtotalCents >= coupon.minSubtotalCents,
    409,
    'The order does not meet the coupon minimum.'
  );
  assert(
    coupon.usageLimit === null ||
      coupon.usageLimit === undefined ||
      coupon.usesCount < coupon.usageLimit,
    409,
    'This coupon has reached its usage limit.'
  );
  const raw =
    coupon.kind === 'percent'
      ? Math.round((subtotalCents * coupon.value) / 10000)
      : coupon.value;
  return Math.min(subtotalCents, raw, coupon.maxDiscountCents ?? Infinity);
}

// Preview the same rules used at checkout, while retaining the terms needed to
// explain why a known coupon cannot be applied to the current order.
export function previewCoupon(coupon, subtotalCents, now = new Date()) {
  let discountCents = 0;
  let reason = null;
  try {
    discountCents = calculateCouponDiscount(coupon, subtotalCents, now);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    reason = error.message;
  }
  return {
    couponId: coupon.id,
    code: coupon.code,
    kind: coupon.kind,
    value: coupon.value,
    minSubtotalCents: coupon.minSubtotalCents,
    maxDiscountCents: coupon.maxDiscountCents,
    startsAt: coupon.startsAt,
    expiresAt: coupon.expiresAt,
    usageLimit: coupon.usageLimit,
    usesCount: coupon.usesCount,
    active: coupon.active,
    eligible: reason === null,
    discountCents,
    reason,
    subtotalCents,
    shortfallCents: Math.max(0, coupon.minSubtotalCents - subtotalCents),
  };
}
