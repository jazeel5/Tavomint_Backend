import { expandMealSelection } from './meal-offers.js';
import { randomUUID } from 'node:crypto';
import { assert, quantityMilli } from '../../shared/domain.js';
import { getOrder, assertActive } from './orders.repository.js';
import { requestHash, recordOrderAction } from './order.service.js';
import { syncOrderFromKots } from '../kitchen/kitchen.repository.js';
import { allocateSplitFinancials, combineBillFinancials } from './bill-math.js';
import {
  assertFulfillmentEditable,
  setFulfillmentState,
} from '../fulfillment/fulfillment-state.js';
export async function lockBills(db, ids) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))");
  const unique = [...new Set(ids)].sort();
  const { rows } = await db.query(
    'SELECT * FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [unique]
  );
  assert(
    rows.length === unique.length,
    404,
    'One or more bills no longer exist.'
  );
  return new Map(rows.map((row) => [row.id, row]));
}
function noLoyalty(order) {
  assert(
    !order.loyalty_points_redeemed && !order.loyalty_discount_cents,
    409,
    'A bill with redeemed loyalty points cannot be split or merged.'
  );
}
function snapshot(order) {
  return {
    id: order.id,
    number: order.number,
    type: order.type,
    tableId: order.tableId,
    tableName: order.tableName,
    customerId: order.customerId,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerAlternatePhone: order.customerAlternatePhone,
    customerEmail: order.customerEmail,
    customerAddress: order.customerAddress,
    assignedTo: order.assignedTo,
    assignedToName: order.assignedToName,
    fulfillmentStatus: order.fulfillmentStatus,
    deliveryEmployeeId: order.deliveryEmployeeId,
    deliveryEmployeeName: order.deliveryEmployeeName,
    subtotalCents: order.subtotalCents,
    discountCents: order.discountCents,
    discountType: order.discountType,
    discountPercentBps: order.discountPercentBps,
    roundOffEnabled: order.roundOffEnabled,
    roundOffCents: order.roundOffCents,
    taxRateBps: order.taxRateBps,
    taxCents: order.taxCents,
    totalCents: order.totalCents,
    notes: order.notes,
    couponCode: order.couponCode,
    items: order.items,
    removedItems: order.removedItems,
  };
}
async function replay(db, orderId, key, action, hash) {
  const prior = (
    await db.query(
      'SELECT action,request_hash,result FROM order_mutations WHERE order_id=$1 AND idempotency_key=$2',
      [orderId, key]
    )
  ).rows[0];
  if (prior)
    assert(
      prior.action === action && prior.request_hash === hash,
      409,
      'This request key was used for different bill changes.'
    );
  return prior?.result;
}
async function saveMutation(db, orderId, key, action, hash, result) {
  await db.query(
    'INSERT INTO order_mutations(order_id,idempotency_key,action,request_hash,result) VALUES($1,$2,$3,$4,$5)',
    [orderId, key, action, hash, JSON.stringify(result)]
  );
}
async function updateTotals(db, id, t) {
  await db.query(
    'UPDATE orders SET subtotal_cents=$1,discount_cents=$2,tax_cents=$3,total_cents=$4,tax_adjustment_cents=$5,round_off_cents=$7,discount_type=$8,discount_percent_bps=$9,updated_at=now() WHERE id=$6',
    [
      t.subtotalCents,
      t.discountCents,
      t.taxCents,
      t.totalCents,
      t.taxAdjustmentCents,
      id,
      t.roundOffCents,
      t.discountType,
      t.discountPercentBps,
    ]
  );
}
async function moveLineStock(db, sourceId, targetId, itemIds) {
  const amounts = (
    await db.query(
      'SELECT inventory_id,SUM(quantity) AS quantity FROM order_item_stock WHERE order_item_id=ANY($1::uuid[]) GROUP BY inventory_id ORDER BY inventory_id',
      [itemIds]
    )
  ).rows;
  for (const amount of amounts) {
    const stock = (
      await db.query(
        'SELECT quantity FROM order_stock WHERE order_id=$1 AND inventory_id=$2 FOR UPDATE',
        [sourceId, amount.inventory_id]
      )
    ).rows[0];
    assert(
      stock && quantityMilli(stock.quantity) >= quantityMilli(amount.quantity),
      409,
      'Ingredient allocation no longer matches this bill. Split was not applied.'
    );
    if (quantityMilli(stock.quantity) === quantityMilli(amount.quantity))
      await db.query(
        'DELETE FROM order_stock WHERE order_id=$1 AND inventory_id=$2',
        [sourceId, amount.inventory_id]
      );
    else
      await db.query(
        'UPDATE order_stock SET quantity=quantity-$1 WHERE order_id=$2 AND inventory_id=$3',
        [amount.quantity, sourceId, amount.inventory_id]
      );
    await db.query(
      'INSERT INTO order_stock(order_id,inventory_id,quantity) VALUES($1,$2,$3) ON CONFLICT(order_id,inventory_id) DO UPDATE SET quantity=order_stock.quantity+EXCLUDED.quantity',
      [targetId, amount.inventory_id, amount.quantity]
    );
  }
}
export async function splitBill(db, sourceId, input, user) {
  const map = await lockBills(db, [sourceId]),
    source = map.get(sourceId),
    hash = requestHash(input);
  const prior = await replay(db, sourceId, input.idempotencyKey, 'split', hash);
  if (prior)
    return {
      source: await getOrder(sourceId, db),
      split: await getOrder(prior.splitId, db),
    };
  assertActive(source);
  assertFulfillmentEditable(source);
  noLoyalty(source);
  const lines = (
    await db.query(
      'SELECT * FROM order_items WHERE order_id=$1 AND voided_at IS NULL ORDER BY id FOR UPDATE',
      [sourceId]
    )
  ).rows;
  assert(
    new Set(input.itemIds).size === input.itemIds.length,
    400,
    'Select each item only once.'
  );
  input = { ...input, itemIds: expandMealSelection(lines, input.itemIds) };
  const selected = new Set(input.itemIds);
  assert(
    selected.size === input.itemIds.length,
    400,
    'Choose each item line only once.'
  );
  assert(
    selected.size < lines.length,
    400,
    'Leave at least one item line on the original bill.'
  );
  const moved = lines.filter((line) => selected.has(line.id));
  assert(
    moved.length === selected.size,
    400,
    'A selected line is not on this bill.'
  );
  assert(
    moved.every((line) => line.stock_recorded),
    409,
    'Selected legacy lines do not have individual ingredient snapshots. They can be merged as a whole bill, but cannot be safely split.'
  );
  const before = snapshot(await getOrder(sourceId, db));
  const allocation = allocateSplitFinancials(
    source,
    moved.reduce((sum, line) => sum + line.total_cents, 0)
  );
  const t = allocation.split;
  const child = (
    await db.query(
      'INSERT INTO orders(type,table_id,service_table_id,table_name,customer_id,customer_name,customer_phone,customer_email,customer_address,customer_notes,assigned_to,assigned_to_name,status,subtotal_cents,discount_cents,tax_cents,total_cents,tax_rate_bps,tax_adjustment_cents,notes,coupon_code,created_by,idempotency_key,request_hash,split_from_order_id,customer_alternate_phone,discount_type,discount_percent_bps,round_off_enabled,round_off_cents) VALUES($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING id',
      [
        source.type,
        source.table_id || source.service_table_id,
        source.table_name,
        source.customer_id,
        source.customer_name,
        source.customer_phone,
        source.customer_email,
        source.customer_address,
        source.customer_notes,
        source.assigned_to,
        source.assigned_to_name,
        source.status,
        t.subtotalCents,
        t.discountCents,
        t.taxCents,
        t.totalCents,
        source.tax_rate_bps,
        t.taxAdjustmentCents,
        source.notes,
        source.coupon_code,
        user.id,
        randomUUID(),
        hash,
        sourceId,
        source.customer_alternate_phone,
        t.discountType,
        t.discountPercentBps,
        t.roundOffEnabled,
        t.roundOffCents,
      ]
    )
  ).rows[0];
  await db.query(
    'UPDATE orders SET preparing_started_at=$1,ready_at=$2,delivery_employee_id=$3,delivery_employee_name=$4,delivery_assigned_at=$5 WHERE id=$6',
    [
      source.preparing_started_at,
      source.ready_at,
      source.delivery_employee_id,
      source.delivery_employee_name,
      source.delivery_assigned_at,
      child.id,
    ]
  );
  await moveLineStock(db, sourceId, child.id, input.itemIds);
  await db.query(
    'UPDATE order_items SET order_id=$1 WHERE id=ANY($2::uuid[])',
    [child.id, input.itemIds]
  );
  await updateTotals(db, sourceId, allocation.source);
  const { invalidateOrderPrints } =
    await import('../printing/printing.repository.js');
  await invalidateOrderPrints(db, sourceId);
  await syncOrderFromKots(db, sourceId, user);
  await syncOrderFromKots(db, child.id, user);
  await db.query(
    "INSERT INTO order_bill_links(source_order_id,target_order_id,kind,actor_id,actor_name,reason,snapshot) VALUES($1,$2,'split',$3,$4,$5,$6)",
    [
      sourceId,
      child.id,
      user.id,
      user.name,
      input.reason,
      JSON.stringify({ original: before, itemIds: input.itemIds, allocation }),
    ]
  );
  await recordOrderAction(db, user, sourceId, 'bill.split', {
    reason: input.reason,
    splitOrderId: child.id,
    itemIds: input.itemIds,
    original: before,
    remaining: allocation.source,
  });
  await recordOrderAction(db, user, child.id, 'bill.split_created', {
    reason: input.reason,
    sourceOrderId: sourceId,
    sourceOrderNumber: Number(source.number),
    allocated: allocation.split,
  });
  await saveMutation(db, sourceId, input.idempotencyKey, 'split', hash, {
    splitId: child.id,
  });
  return {
    source: await getOrder(sourceId, db),
    split: await getOrder(child.id, db),
  };
}
export async function mergeBills(db, targetId, input, user) {
  assert(
    !input.sourceOrderIds.includes(targetId),
    400,
    'The target bill cannot also be a source.'
  );
  assert(
    new Set(input.sourceOrderIds).size === input.sourceOrderIds.length,
    400,
    'Choose each source bill only once.'
  );
  const map = await lockBills(db, [targetId, ...input.sourceOrderIds]),
    target = map.get(targetId),
    hash = requestHash(input);
  const prior = await replay(db, targetId, input.idempotencyKey, 'merge', hash);
  if (prior)
    return {
      target: await getOrder(targetId, db),
      merged: await Promise.all(prior.sourceIds.map((id) => getOrder(id, db))),
    };
  const sources = input.sourceOrderIds.map((id) => map.get(id)),
    all = [target, ...sources];
  for (const order of all) {
    assertActive(order);
    assertFulfillmentEditable(order);
    noLoyalty(order);
  }
  assert(
    all.every((o) => o.type === target.type),
    409,
    'Only bills with the same service type can be merged.'
  );
  const totals = combineBillFinancials(all);
  const count = Number(
    (
      await db.query(
        'SELECT count(*) AS count FROM order_items WHERE order_id=ANY($1::uuid[]) AND voided_at IS NULL',
        [[targetId, ...input.sourceOrderIds]]
      )
    ).rows[0].count
  );
  assert(
    count <= 500,
    400,
    'A merged bill can contain at most 500 item lines.'
  );
  const originalTarget = snapshot(await getOrder(targetId, db));
  const { invalidateOrderPrints } =
    await import('../printing/printing.repository.js');
  const originalSources = [];
  for (const source of sources) {
    const before = snapshot(await getOrder(source.id, db));
    originalSources.push(before);
    await db.query(
      'INSERT INTO order_stock(order_id,inventory_id,quantity) SELECT $1,inventory_id,quantity FROM order_stock WHERE order_id=$2 ON CONFLICT(order_id,inventory_id) DO UPDATE SET quantity=order_stock.quantity+EXCLUDED.quantity',
      [targetId, source.id]
    );
    await db.query('DELETE FROM order_stock WHERE order_id=$1', [source.id]);
    await db.query(
      'UPDATE order_items SET order_id=$1 WHERE order_id=$2 AND voided_at IS NULL',
      [targetId, source.id]
    );
    await db.query(
      "UPDATE orders SET status='merged',merged_into_order_id=$1,bill_snapshot=$2,subtotal_cents=0,discount_cents=0,tax_cents=0,total_cents=0,tax_adjustment_cents=0,round_off_cents=0,updated_at=now() WHERE id=$3",
      [targetId, JSON.stringify(before), source.id]
    );
    await setFulfillmentState(db, source, 'cancelled', user, {
      reason: 'Bill merged',
      targetOrderId: targetId,
    });
    await invalidateOrderPrints(db, source.id);
    await db.query(
      "INSERT INTO order_bill_links(source_order_id,target_order_id,kind,actor_id,actor_name,reason,snapshot) VALUES($1,$2,'merge',$3,$4,$5,$6)",
      [
        source.id,
        targetId,
        user.id,
        user.name,
        input.reason,
        JSON.stringify(before),
      ]
    );
    await recordOrderAction(db, user, source.id, 'bill.merged', {
      targetOrderId: targetId,
      targetOrderNumber: Number(target.number),
      reason: input.reason,
      original: before,
    });
  }
  await updateTotals(db, targetId, totals);
  await invalidateOrderPrints(db, targetId);
  const couponCodes = [
    ...new Set(all.map((o) => o.coupon_code).filter(Boolean)),
  ];
  if (couponCodes.length)
    await db.query('UPDATE orders SET coupon_code=$1 WHERE id=$2', [
      couponCodes.join(', '),
      targetId,
    ]);
  await syncOrderFromKots(db, targetId, user);
  await recordOrderAction(db, user, targetId, 'bill.merge_received', {
    reason: input.reason,
    sourceOrderIds: input.sourceOrderIds,
    originalTarget,
    originalSources,
    totals,
  });
  await saveMutation(db, targetId, input.idempotencyKey, 'merge', hash, {
    sourceIds: input.sourceOrderIds,
  });
  return {
    target: await getOrder(targetId, db),
    merged: await Promise.all(sources.map((source) => getOrder(source.id, db))),
  };
}
