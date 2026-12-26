import { hasPermission } from '../access/permissions.js';
import { assert } from '../../shared/domain.js';
import { getOrder } from '../orders/orders.repository.js';
import { recordOrderAction } from '../orders/order.service.js';
import { syncOrderFromKots } from '../kitchen/kitchen.repository.js';
import {
  assertFulfillmentTransition,
  setFulfillmentState,
  finishedFulfillmentStates,
} from './fulfillment-state.js';

export async function updateFulfillment(db, orderId, input, user) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))");
  const order = (
    await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])
  ).rows[0];
  assert(order, 404, 'Order not found.');
  assert(
    order.fulfillment_revision === input.expectedRevision,
    409,
    'Fulfillment changed. Refresh the order and try again.'
  );
  assert(
    !['cancelled', 'merged'].includes(order.status) &&
      order.payment_status !== 'refunded',
    409,
    'Cancelled, merged or refunded orders cannot be fulfilled.'
  );
  const target = input.status || order.fulfillment_status;
  assertFulfillmentTransition(order, target);
  if (input.status && ['preparing', 'ready'].includes(input.status))
    assert(
      hasPermission(user, 'kitchen.manage'),
      403,
      'Kitchen permission is required to update preparation.'
    );
  if (
    Object.hasOwn(input, 'deliveryEmployeeId') ||
    (input.status && !['preparing', 'ready'].includes(input.status))
  )
    assert(
      hasPermission(user, 'delivery.manage'),
      403,
      'Delivery and takeaway permission is required to assign staff or hand over orders.'
    );
  let employeeId = order.delivery_employee_id;
  let employeeName = order.delivery_employee_name;
  if (Object.hasOwn(input, 'deliveryEmployeeId')) {
    assert(
      order.type === 'delivery' &&
        !finishedFulfillmentStates.includes(order.fulfillment_status),
      409,
      'Assign delivery staff only to an unfinished delivery order.'
    );
    employeeId = input.deliveryEmployeeId;
    employeeName = null;
  }
  if (
    employeeId &&
    (Object.hasOwn(input, 'deliveryEmployeeId') ||
      target === 'out_for_delivery')
  ) {
    const employee = (
      await db.query(
        'SELECT id,name,active FROM employees WHERE id=$1 FOR SHARE',
        [employeeId]
      )
    ).rows[0];
    assert(employee?.active, 409, 'Choose an active delivery employee.');
    employeeName = employee.name;
  }
  if (target === 'out_for_delivery')
    assert(
      employeeId,
      409,
      'Assign an active delivery employee before dispatch.'
    );
  if (target === 'delivered' && target !== order.fulfillment_status)
    assert(
      employeeId,
      409,
      'Keep a delivery employee assigned when marking an order delivered.'
    );
  if (
    target !== order.fulfillment_status &&
    ['preparing', 'ready'].includes(target)
  ) {
    const shared = await db.query(
      `SELECT 1 FROM kot_items own JOIN order_items i ON i.id=own.order_item_id JOIN kot_items peer ON peer.ticket_id=own.ticket_id JOIN order_items other ON other.id=peer.order_item_id JOIN orders bill ON bill.id=other.order_id WHERE i.order_id=$1 AND i.voided_at IS NULL AND other.voided_at IS NULL AND other.order_id<>$1 AND bill.status NOT IN ('cancelled','merged') AND bill.payment_status<>'refunded' LIMIT 1`,
      [orderId]
    );
    assert(
      !shared.rowCount,
      409,
      'This order shares kitchen batches. Advance those tickets from the kitchen display.'
    );
    const tickets = (
      await db.query(
        `SELECT DISTINCT k.id,k.status FROM kot_tickets k JOIN kot_items m ON m.ticket_id=k.id JOIN order_items i ON i.id=m.order_item_id WHERE i.order_id=$1 AND i.voided_at IS NULL`,
        [orderId]
      )
    ).rows;
    assert(
      tickets.length > 0,
      409,
      'The order has no kitchen items to prepare.'
    );
    assert(
      !tickets.some((ticket) => ticket.status === 'cancelled'),
      409,
      'A live item has a cancelled kitchen ticket. Review the kitchen tickets.'
    );
    await db.query(
      `UPDATE kot_tickets SET status=$1,updated_at=clock_timestamp() WHERE id=ANY($2::uuid[]) AND status IN ('open','preparing')`,
      [target, tickets.map((ticket) => ticket.id)]
    );
    await syncOrderFromKots(db, orderId, user);
  } else if (target !== order.fulfillment_status) {
    const readiness = (
      await db.query(
        `SELECT count(*)::integer AS count,count(*) FILTER(WHERE k.status<>'ready')::integer AS unfinished FROM order_items i JOIN kot_items m ON m.order_item_id=i.id JOIN kot_tickets k ON k.id=m.ticket_id WHERE i.order_id=$1 AND i.voided_at IS NULL`,
        [orderId]
      )
    ).rows[0];
    assert(
      readiness.count > 0 && readiness.unfinished === 0,
      409,
      'All kitchen tickets must be ready before handover.'
    );
    await setFulfillmentState(db, order, target, user);
  }
  if (
    Object.hasOwn(input, 'deliveryEmployeeId') &&
    (employeeId !== order.delivery_employee_id ||
      employeeName !== order.delivery_employee_name)
  ) {
    await db.query(
      'UPDATE orders SET delivery_employee_id=$1,delivery_employee_name=$2,delivery_assigned_at=CASE WHEN $1::uuid IS NULL THEN NULL ELSE clock_timestamp() END,fulfillment_revision=fulfillment_revision+1,fulfillment_updated_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$3',
      [employeeId, employeeName, orderId]
    );
    await recordOrderAction(
      db,
      user,
      orderId,
      'fulfillment.delivery_assigned',
      { fromEmployeeId: order.delivery_employee_id, employeeId, employeeName }
    );
  }
  return getOrder(orderId, db);
}
