import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';

export const fulfillmentStates = [
  'new',
  'preparing',
  'ready',
  'out_for_delivery',
  'delivered',
  'collected',
  'served',
  'cancelled',
];
export const liveFulfillmentStates = [
  'new',
  'preparing',
  'ready',
  'out_for_delivery',
];
export const handoverStates = [
  'out_for_delivery',
  'delivered',
  'collected',
  'served',
];
export const finishedFulfillmentStates = [
  'delivered',
  'collected',
  'served',
  'cancelled',
];

export function kitchenFulfillment({ opened = 0, preparing = 0, ready = 0 }) {
  if (!opened && !preparing && ready > 0) return 'ready';
  if (preparing > 0 || ready > 0) return 'preparing';
  return 'new';
}

export function assertFulfillmentEditable(order) {
  assert(
    !handoverStates.includes(order.fulfillment_status),
    409,
    'This order has already been handed over. Its items, table and bill allocation cannot be changed.'
  );
}

export function assertFulfillmentTransition(order, target) {
  const current = order.fulfillment_status;
  assert(
    !['cancelled', 'merged'].includes(order.status) &&
      order.payment_status !== 'refunded',
    409,
    'Cancelled, merged or refunded orders cannot be fulfilled.'
  );
  const allowed = {
    new: ['preparing'],
    preparing: ['ready'],
    ready: [
      order.type === 'delivery'
        ? 'out_for_delivery'
        : order.type === 'takeaway'
          ? 'collected'
          : 'served',
    ],
    out_for_delivery: order.type === 'delivery' ? ['delivered'] : [],
  };
  assert(
    current === target || allowed[current]?.includes(target),
    409,
    `Cannot change fulfillment from ${current} to ${target}.`
  );
}

// A changed item allocation or destination also invalidates an old board action,
// even when the derived preparation phase remains unchanged.
export async function touchFulfillment(db, orderId) {
  await db.query(
    'UPDATE orders SET fulfillment_revision=fulfillment_revision+1,fulfillment_updated_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1',
    [orderId]
  );
}

// All callers hold the order row lock. This is independent of financial status.
export async function setFulfillmentState(
  db,
  order,
  state,
  user,
  details = {}
) {
  if (order.fulfillment_status === state) return false;
  await db.query(
    `UPDATE orders SET fulfillment_status=$1,fulfillment_revision=fulfillment_revision+1,
      fulfillment_updated_at=clock_timestamp(),updated_at=clock_timestamp(),
      preparing_started_at=CASE WHEN $1 IN ('preparing','ready') THEN COALESCE(preparing_started_at,clock_timestamp()) ELSE preparing_started_at END,
      ready_at=CASE WHEN $1='ready' THEN COALESCE(ready_at,clock_timestamp()) WHEN $1 IN ('new','preparing') THEN NULL ELSE ready_at END,
      out_for_delivery_at=CASE WHEN $1='out_for_delivery' THEN COALESCE(out_for_delivery_at,clock_timestamp()) ELSE out_for_delivery_at END,
      fulfillment_completed_at=CASE WHEN $1 IN ('delivered','collected','served','cancelled') THEN COALESCE(fulfillment_completed_at,clock_timestamp()) ELSE fulfillment_completed_at END,
      pickup_collected_at=CASE WHEN $1='collected' THEN COALESCE(pickup_collected_at,clock_timestamp()) ELSE pickup_collected_at END
      WHERE id=$2`,
    [state, order.id]
  );
  if (user) {
    await db.query(
      'INSERT INTO order_events(order_id,actor_id,actor_name,action,details) VALUES($1,$2,$3,$4,$5)',
      [
        order.id,
        user.id,
        user.name,
        'fulfillment.status_changed',
        JSON.stringify({
          from: order.fulfillment_status,
          to: state,
          ...details,
        }),
      ]
    );
    await audit(db, user.id, 'fulfillment.status_changed', 'order', order.id);
  }
  return true;
}
