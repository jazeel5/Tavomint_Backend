import { expandMealSelection } from './meal-offers.js';
import {
  assert,
  HttpError,
  calculateTotals,
  calculateBillTotals,
  manualDiscountCents,
  orderDiscount,
  quantityMilli,
} from '../../shared/domain.js';
import { assertActive, getOrder } from './orders.repository.js';
import { assertFulfillmentEditable } from '../fulfillment/fulfillment-state.js';
import { lockBills } from './bill.service.js';
import {
  prepareItems,
  consumeStock,
  insertItems,
  requestHash,
  recordOrderAction,
} from './order.service.js';
import { createKot, syncOrderFromKots } from '../kitchen/kitchen.repository.js';

export function amendmentTotals(
  order,
  activeItems,
  { couponTerms, hasRemovals = false } = {}
) {
  // Only the final, discounted bill needs to fit the tax-inclusive total.
  const subtotal = calculateTotals(activeItems, 0, 0).subtotalCents;
  let discount = manualDiscountCents(subtotal, orderDiscount(order));
  if (couponTerms) {
    assert(
      subtotal >= couponTerms.minSubtotalCents,
      409,
      'The changed order does not meet the original coupon minimum. Keep the required items or cancel and recreate the order without this coupon.'
    );
    discount = Math.min(
      subtotal,
      couponTerms.kind === 'percent'
        ? Math.round((subtotal * couponTerms.value) / 10000)
        : couponTerms.value,
      couponTerms.maxDiscountCents ?? Infinity
    );
  }
  assert(
    discount <= subtotal,
    409,
    order.loyalty_points_redeemed
      ? 'The remaining items must cover the redeemed loyalty discount. Cancel and recreate the order if the redemption must be reversed.'
      : 'The remaining items must cover the existing discount. Ask a cashier to adjust the discount before removing these items.'
  );
  // Percentage discounts are recalculated from the new subtotal, so any tax
  // residue allocated by a split/merge belongs to the previous calculation.
  const adjustment =
    hasRemovals || order.discount_type === 'percent'
      ? 0
      : order.tax_adjustment_cents || 0;
  return calculateBillTotals(
    activeItems,
    { discountCents: discount },
    order.tax_rate_bps,
    {
      roundOffEnabled: order.round_off_enabled || false,
      taxAdjustmentCents: adjustment,
    }
  );
}

async function redeemedCouponTerms(db, order, hasRemovals) {
  if (!order.coupon_code) return null;
  const redemption = (
    await db.query('SELECT terms FROM coupon_redemptions WHERE order_id=$1', [
      order.id,
    ])
  ).rows[0];
  const linked =
    (
      await db.query(
        'SELECT 1 FROM order_bill_links WHERE source_order_id=$1 OR target_order_id=$1 LIMIT 1',
        [order.id]
      )
    ).rowCount > 0;
  if (linked || !redemption?.terms) {
    assert(
      !hasRemovals,
      409,
      linked
        ? 'Items cannot be removed from a split or merged coupon bill because its discount is allocated across bills. Cancel and recreate the affected bill.'
        : 'The original coupon terms are unavailable for this older bill. Cancel and recreate it to remove items safely.'
    );
    return null;
  }
  return redemption.terms;
}

// Appending items and editing a KOT both change the same bill. Reuse the
// original redemption snapshot without consuming a second coupon use.
export async function totalsAfterItemChange(
  db,
  order,
  activeItems,
  hasRemovals = false
) {
  const couponTerms = await redeemedCouponTerms(db, order, hasRemovals);
  return amendmentTotals(order, activeItems, { couponTerms, hasRemovals });
}

async function removeLineStock(
  db,
  orderId,
  removals,
  user,
  reason,
  additionQuantities
) {
  const itemIds = removals.map((line) => line.itemId);
  const stock = (
    await db.query(
      'SELECT order_item_id,inventory_id,quantity FROM order_item_stock WHERE order_item_id=ANY($1::uuid[]) ORDER BY inventory_id,order_item_id',
      [itemIds]
    )
  ).rows;
  const decisions = new Map(
    removals.map((line) => [line.itemId, line.restoreStock])
  );
  const released = new Map(),
    restored = new Map();
  for (const row of stock) {
    const amount = quantityMilli(row.quantity);
    released.set(
      row.inventory_id,
      (released.get(row.inventory_id) || 0) + amount
    );
    if (decisions.get(row.order_item_id))
      restored.set(
        row.inventory_id,
        (restored.get(row.inventory_id) || 0) + amount
      );
  }
  // Lock the union before restoring or consuming anything. Replacement lines
  // can use the returned stock without acquiring ingredient locks out of order.
  const ingredientIds = [
    ...new Set([...released.keys(), ...additionQuantities.keys()]),
  ].sort();
  await db.query(
    'SELECT id FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ingredientIds]
  );
  for (const inventoryId of [...released.keys()].sort()) {
    const amount = released.get(inventoryId);
    const allocation = (
      await db.query(
        'SELECT quantity FROM order_stock WHERE order_id=$1 AND inventory_id=$2 FOR UPDATE',
        [orderId, inventoryId]
      )
    ).rows[0];
    assert(
      allocation && quantityMilli(allocation.quantity) >= amount,
      409,
      'The ingredient snapshot no longer matches this order. No items were changed.'
    );
    if (quantityMilli(allocation.quantity) === amount)
      await db.query(
        'DELETE FROM order_stock WHERE order_id=$1 AND inventory_id=$2',
        [orderId, inventoryId]
      );
    else
      await db.query(
        'UPDATE order_stock SET quantity=quantity-$1 WHERE order_id=$2 AND inventory_id=$3',
        [amount / 1000, orderId, inventoryId]
      );
    const returned = restored.get(inventoryId) || 0;
    if (returned) {
      await db.query('UPDATE inventory SET quantity=quantity+$1 WHERE id=$2', [
        returned / 1000,
        inventoryId,
      ]);
      await db.query(
        'INSERT INTO inventory_movements(inventory_id,quantity,reason,order_id,actor_id) VALUES($1,$2,$3,$4,$5)',
        [
          inventoryId,
          returned / 1000,
          `Item removed: ${reason}`,
          orderId,
          user.id,
        ]
      );
    }
  }
}

export async function amendOrderItems(db, orderId, input, user) {
  const orders = await lockBills(db, [orderId]),
    order = orders.get(orderId);
  const hash = requestHash(input);
  const previous = (
    await db.query(
      'SELECT action,request_hash FROM order_mutations WHERE order_id=$1 AND idempotency_key=$2',
      [orderId, input.idempotencyKey]
    )
  ).rows[0];
  if (previous) {
    assert(
      previous.action === 'amend_items' && previous.request_hash === hash,
      409,
      'This request key was used with different item changes.'
    );
    return getOrder(orderId, db);
  }
  assertActive(order);
  assertFulfillmentEditable(order);
  if (
    new Date(order.updated_at).getTime() !== Date.parse(input.expectedUpdatedAt)
  ) {
    const error = new HttpError(
      409,
      'This order changed while you were editing. Refresh the order and review your changes.'
    );
    error.publicCode = 'ORDER_CHANGED';
    throw error;
  }
  const lines = (
    await db.query(
      'SELECT * FROM order_items WHERE order_id=$1 AND voided_at IS NULL ORDER BY id FOR UPDATE',
      [orderId]
    )
  ).rows;
  const removalIds = expandMealSelection(
    lines,
    input.removals.map((line) => line.itemId)
  );
  const decisions = new Map(
    input.removals.map((line) => [line.itemId, line.restoreStock])
  );
  for (const line of lines.filter((l) => removalIds.includes(l.id))) {
    const peers = lines.filter(
      (l) =>
        l.meal_snapshot?.id &&
        l.meal_snapshot.id === line.meal_snapshot?.id &&
        decisions.has(l.id)
    );
    const choices = new Set(peers.map((l) => decisions.get(l.id)));
    assert(
      choices.size <= 1,
      400,
      'Use the same stock decision for every dish in an offer.'
    );
    if (!decisions.has(line.id))
      decisions.set(line.id, peers.length ? decisions.get(peers[0].id) : false);
  }
  input = {
    ...input,
    removals: removalIds.map((itemId) => ({
      itemId,
      restoreStock: decisions.get(itemId),
    })),
  };
  const selected = new Set(removalIds);
  const removed = lines.filter((line) => selected.has(line.id));
  assert(
    removed.length === selected.size,
    409,
    'A selected item was removed or no longer belongs to this bill. Refresh the order.'
  );
  assert(
    removed.every((line) => line.stock_recorded),
    409,
    'A selected legacy item has no individual ingredient snapshot. Cancel the whole order instead of removing that item.'
  );
  const remaining = lines.filter((line) => !selected.has(line.id));
  assert(
    remaining.length + input.additions.length > 0,
    400,
    'Use Cancel order to remove every item.'
  );
  assert(
    remaining.length + input.additions.length <= 500,
    400,
    'An order can contain at most 500 active item lines.'
  );
  const prepared = input.additions.length
    ? await prepareItems(db, input.additions, order.type)
    : { items: [], quantities: new Map() };
  assert(
    remaining.length + prepared.items.length <= 500,
    400,
    'An order can contain at most 500 active dish lines.'
  );
  const totals = await totalsAfterItemChange(
    db,
    order,
    [
      ...remaining.map((line) => ({
        quantity: line.quantity,
        unitPriceCents: line.unit_price_cents,
      })),
      ...prepared.items,
    ],
    removed.length > 0
  );
  await removeLineStock(
    db,
    orderId,
    input.removals,
    user,
    input.reason,
    prepared.quantities
  );
  for (const removal of input.removals)
    await db.query(
      'UPDATE order_items SET voided_at=clock_timestamp(),void_reason=$1,voided_by=$2,voided_by_name=$3,stock_restored=$4 WHERE id=$5 AND voided_at IS NULL',
      [input.reason, user.id, user.name, removal.restoreStock, removal.itemId]
    );
  await consumeStock(db, orderId, prepared.quantities, user.id);
  // Automatic KOT printing reads the updated bill balance for its payment QR.
  await db.query(
    'UPDATE orders SET subtotal_cents=$1,discount_cents=$2,tax_cents=$3,total_cents=$4,tax_adjustment_cents=$5,round_off_cents=$7,updated_at=clock_timestamp() WHERE id=$6',
    [
      totals.subtotalCents,
      totals.discountCents,
      totals.taxCents,
      totals.totalCents,
      totals.taxAdjustmentCents,
      orderId,
      totals.roundOffCents,
    ]
  );
  let ticket = null;
  if (prepared.items.length) {
    const itemIds = await insertItems(db, orderId, prepared.items);
    ticket = await createKot(db, order, itemIds, user, {
      autoPrint: !removed.length,
      changeReason: removed.length ? input.reason : null,
    });
  }
  // All-void tickets remain in history but must not keep kitchen work or a bill
  // open. A shared ticket stays active while any live bill still needs its food.
  if (removed.length)
    await db.query(
      "UPDATE kot_tickets k SET status='cancelled',updated_at=now() WHERE EXISTS(SELECT 1 FROM kot_items m WHERE m.ticket_id=k.id AND m.order_item_id=ANY($1::uuid[])) AND NOT EXISTS(SELECT 1 FROM kot_items m JOIN order_items i ON i.id=m.order_item_id JOIN orders o ON o.id=i.order_id WHERE m.ticket_id=k.id AND i.voided_at IS NULL AND o.status NOT IN ('cancelled','merged'))",
      [[...selected]]
    );
  await syncOrderFromKots(db, orderId, user);
  const { enqueueKotRemoval, enqueueKotReplacement } =
    await import('../printing/printing.repository.js');
  if (removed.length && ticket)
    ticket = await enqueueKotReplacement(db, {
      order,
      itemIds: [...selected],
      tickets: ticket.tickets,
      reason: input.reason,
      user,
    });
  else
    await enqueueKotRemoval(db, {
      orderId,
      itemIds: [...selected],
      reason: input.reason,
      user,
    });
  await db.query(
    'INSERT INTO order_mutations(order_id,idempotency_key,action,request_hash,result) VALUES($1,$2,$3,$4,$5)',
    [
      orderId,
      input.idempotencyKey,
      'amend_items',
      hash,
      JSON.stringify({
        removedItemIds: [...selected],
        kotId: ticket?.id || null,
        tickets: ticket?.tickets || [],
      }),
    ]
  );
  await recordOrderAction(db, user, orderId, 'order.items_amended', {
    reason: input.reason,
    removedItems: removed.map((line) => ({
      id: line.id,
      name: line.name,
      quantity: line.quantity,
      totalCents: line.total_cents,
      stockRestored: input.removals.find((value) => value.itemId === line.id)
        .restoreStock,
    })),
    addedItems: prepared.items.map((line) => ({
      name: line.name,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
    })),
    kotId: ticket?.id || null,
    kotNumber: ticket?.number || null,
    tickets: ticket?.tickets || [],
    before: {
      subtotalCents: order.subtotal_cents,
      discountCents: order.discount_cents,
      taxCents: order.tax_cents,
      totalCents: order.total_cents,
      roundOffCents: order.round_off_cents || 0,
    },
    after: totals,
  });
  return getOrder(orderId, db);
}
