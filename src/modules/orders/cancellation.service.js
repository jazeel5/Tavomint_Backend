import { assert } from '../../shared/domain.js';
import { recordOrderAction } from './order.service.js';
import {
  assertFulfillmentEditable,
  setFulfillmentState,
} from '../fulfillment/fulfillment-state.js';
// Caller owns the bill-lineage lock and the order row lock.
export async function cancelUnpaidOrder(
  db,
  order,
  user,
  reason,
  { credit = false } = {}
) {
  const { lockPrintQueue, invalidateOrderPrints } =
    await import('../printing/printing.repository.js');
  // A print start and cancellation must see one committed kitchen state.
  await lockPrintQueue(db);
  assertFulfillmentEditable(order);
  assert(
    order.payment_status === 'unpaid' &&
      (['open', 'preparing', 'ready'].includes(order.status) ||
        (credit && order.status === 'completed')),
    409,
    'Only an unpaid order can be cancelled.'
  );
  const stocks = (
    await db.query(
      'SELECT i.id,s.quantity FROM order_stock s JOIN inventory i ON i.id=s.inventory_id WHERE s.order_id=$1 ORDER BY i.id FOR UPDATE OF i',
      [order.id]
    )
  ).rows;
  for (const stock of stocks) {
    await db.query('UPDATE inventory SET quantity=quantity+$1 WHERE id=$2', [
      stock.quantity,
      stock.id,
    ]);
    await db.query(
      'INSERT INTO inventory_movements(inventory_id,quantity,reason,order_id,actor_id) VALUES($1,$2,$3,$4,$5)',
      [stock.id, stock.quantity, `Cancelled: ${reason}`, order.id, user.id]
    );
  }
  await db.query(
    "UPDATE orders SET status='cancelled',cancellation_reason=$1,updated_at=now() WHERE id=$2",
    [reason, order.id]
  );
  await setFulfillmentState(db, order, 'cancelled', user, { reason });
  await invalidateOrderPrints(db, order.id);
  await db.query(
    "UPDATE kot_tickets k SET status='cancelled',updated_at=now() WHERE EXISTS(SELECT 1 FROM kot_items m JOIN order_items i ON i.id=m.order_item_id WHERE m.ticket_id=k.id AND i.order_id=$1) AND NOT EXISTS(SELECT 1 FROM kot_items m JOIN order_items i ON i.id=m.order_item_id JOIN orders bill ON bill.id=i.order_id WHERE m.ticket_id=k.id AND i.voided_at IS NULL AND bill.status NOT IN ('cancelled','merged'))",
    [order.id]
  );
  const { reverseLoyalty } = await import('../addons/addons.routes.js');
  await reverseLoyalty(db, order.id, user.id);
  await recordOrderAction(db, user, order.id, 'order.cancelled', {
    reason,
    creditAccount: credit,
    restoredIngredients: stocks.map((s) => ({
      inventoryId: s.id,
      quantity: Number(s.quantity),
    })),
  });
}
