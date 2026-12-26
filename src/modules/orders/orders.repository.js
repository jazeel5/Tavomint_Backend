import { pool } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
import { getKots } from '../kitchen/kitchen.repository.js';
import { getCreditBills } from '../customer-accounts/customer-accounts.repository.js';
export async function getOrders(
  db = pool,
  { orderId, orderIds, status, limit = 500, settledFrom, settledTo } = {}
) {
  const parameters = [];
  const clauses = [];
  if (orderId) {
    parameters.push(orderId);
    clauses.push('o.id=$1');
  } else if (status === 'active')
    clauses.push("o.status IN ('open','preparing','ready')");
  else if (status && status !== 'all') {
    parameters.push(status);
    clauses.push('o.status=$1');
  }
  if (orderIds) {
    parameters.push(orderIds);
    clauses.push(`o.id=ANY($${parameters.length}::uuid[])`);
  }
  if (settledFrom && settledTo) {
    parameters.push(settledFrom, settledTo);
    clauses.push(
      `o.payment_status='paid' AND o.settled_at >= ($${parameters.length - 1}::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND o.settled_at < (($${parameters.length}::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')`
    );
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  parameters.push(limit);
  const { rows } = await db.query(
    `SELECT o.id,o.number,o.type,o.table_id AS "tableId",COALESCE(o.table_name,t.name) AS "tableName",o.customer_id AS "customerId",COALESCE(o.customer_name,c.name) AS "customerName",o.status,o.payment_status AS "paymentStatus",o.subtotal_cents AS "subtotalCents",o.discount_cents AS "discountCents",o.discount_type AS "discountType",o.discount_percent_bps AS "discountPercentBps",o.round_off_enabled AS "roundOffEnabled",o.round_off_cents AS "roundOffCents",o.tax_rate_bps AS "taxRateBps",o.tax_cents AS "taxCents",o.total_cents AS "totalCents",o.notes,o.service_table_id AS "serviceTableId",o.split_from_order_id AS "splitFromOrderId",o.merged_into_order_id AS "mergedIntoOrderId",o.bill_snapshot AS "billSnapshot",o.invoice_issuer AS "invoiceIssuer",o.invoice_issued_at AS "invoiceIssuedAt",o.tax_adjustment_cents AS "taxAdjustmentCents",o.loyalty_points_redeemed AS "loyaltyPointsRedeemed",o.loyalty_discount_cents AS "loyaltyDiscountCents",o.coupon_code AS "couponCode",o.assigned_to AS "assignedTo",o.assigned_to_name AS "assignedToName",o.customer_phone AS "customerPhone",o.customer_alternate_phone AS "customerAlternatePhone",o.customer_email AS "customerEmail",o.customer_address AS "customerAddress",o.customer_notes AS "customerNotes",o.cancellation_reason AS "cancellationReason",o.refund_reason AS "refundReason",o.fulfillment_status AS "fulfillmentStatus",o.fulfillment_revision AS "fulfillmentRevision",o.fulfillment_updated_at AS "fulfillmentUpdatedAt",o.fulfillment_completed_at AS "fulfillmentCompletedAt",o.preparing_started_at AS "preparingStartedAt",o.ready_at AS "readyAt",o.delivery_employee_id AS "deliveryEmployeeId",o.delivery_employee_name AS "deliveryEmployeeName",o.delivery_assigned_at AS "deliveryAssignedAt",o.out_for_delivery_at AS "outForDeliveryAt",o.fulfillment_imported AS "fulfillmentImported",o.settled_at AS "settledAt",o.created_at AS "createdAt",o.updated_at AS "updatedAt",
  COALESCE((SELECT json_agg(json_build_object('id',i.id,'menuItemId',i.menu_item_id,'name',i.name,'meal',i.meal_snapshot,'isComplimentary',i.is_complimentary,'quantity',i.quantity,'unitPriceCents',i.unit_price_cents,'totalCents',i.total_cents,'notes',i.notes,'originOrderId',i.origin_order_id,'canSplit',i.stock_recorded,'baseName',i.base_name,'basePriceCents',i.base_price_cents,'variant',i.variant_snapshot,'addOns',i.addons_snapshot,'voidedAt',i.voided_at,'voidReason',i.void_reason,'voidedBy',i.voided_by,'voidedByName',i.voided_by_name,'stockRestored',i.stock_restored) ORDER BY i.created_at,i.id) FROM order_items i WHERE i.order_id=o.id),'[]'::json) AS items,
  COALESCE((SELECT json_agg(json_build_object('id',p.id,'method',p.method,'amountCents',p.amount_cents,'createdAt',p.created_at) ORDER BY p.created_at,p.id) FROM payments p WHERE p.order_id=o.id AND NOT p.voided),'[]'::json) AS payments
  FROM orders o LEFT JOIN dining_tables t ON t.id=o.table_id LEFT JOIN customers c ON c.id=o.customer_id ${where} ORDER BY ${settledFrom ? 'o.settled_at' : 'o.created_at'} DESC LIMIT $${parameters.length}`,
    parameters
  );
  const accountBills = await getCreditBills(
    db,
    rows.map((r) => r.id)
  );
  const tickets = rows.length
    ? await getKots(db, { orderIds: rows.map((r) => r.id) })
    : [];
  const byOrder = new Map();
  for (const ticket of tickets) {
    for (const linkedOrderId of new Set([
      ticket.orderId,
      ...ticket.items.map((item) => item.billId),
    ])) {
      if (!byOrder.has(linkedOrderId)) byOrder.set(linkedOrderId, []);
      byOrder.get(linkedOrderId).push(ticket);
    }
  }
  const links = rows.length
    ? (
        await db.query(
          `SELECT l.source_order_id,l.target_order_id,l.kind,s.number AS source_number,s.status AS source_status,s.payment_status AS source_payment_status,COALESCE((s.bill_snapshot->>'totalCents')::integer,s.total_cents) AS source_total,t.number AS target_number,t.status AS target_status,t.payment_status AS target_payment_status,COALESCE((t.bill_snapshot->>'totalCents')::integer,t.total_cents) AS target_total FROM order_bill_links l JOIN orders s ON s.id=l.source_order_id JOIN orders t ON t.id=l.target_order_id WHERE l.source_order_id=ANY($1::uuid[]) OR l.target_order_id=ANY($1::uuid[]) ORDER BY l.created_at`,
          [rows.map((r) => r.id)]
        )
      ).rows
    : [];
  const billsByOrder = new Map(
    accountBills.map((bill) => [bill.orderId, bill])
  );
  const linksByOrder = new Map();
  for (const link of links) {
    for (const source of [true, false]) {
      const orderId = source ? link.source_order_id : link.target_order_id;
      if (!linksByOrder.has(orderId)) linksByOrder.set(orderId, []);
      linksByOrder.get(orderId).push({
        id: source ? link.target_order_id : link.source_order_id,
        number: Number(source ? link.target_number : link.source_number),
        relation:
          link.kind === 'split'
            ? source
              ? 'split_child'
              : 'split_parent'
            : source
              ? 'merged_target'
              : 'merged_source',
        status: source ? link.target_status : link.source_status,
        paymentStatus: source
          ? link.target_payment_status
          : link.source_payment_status,
        totalCents: source ? link.target_total : link.source_total,
      });
    }
  }
  return rows.map((r) => ({
    ...r,
    number: Number(r.number),
    items: r.items.filter((item) => !item.voidedAt),
    removedItems: r.items.filter((item) => item.voidedAt),
    accountBill: billsByOrder.get(r.id) || null,
    kotTickets: byOrder.get(r.id) || [],
    linkedBills: linksByOrder.get(r.id) || [],
  }));
}
export async function getOrder(id, db = pool) {
  const orders = await getOrders(db, { orderId: id });
  assert(orders[0], 404, 'Order not found.');
  return orders[0];
}
export async function lockOrder(db, id) {
  const { rows } = await db.query(
    'SELECT * FROM orders WHERE id=$1 FOR UPDATE',
    [id]
  );
  assert(rows[0], 404, 'Order not found.');
  return rows[0];
}
export function assertActive(order) {
  assert(
    order.payment_status === 'unpaid' &&
      ['open', 'preparing', 'ready'].includes(order.status),
    409,
    'This order is no longer active.'
  );
}

export async function orderEvent(db, user, orderId, action, details = {}) {
  await db.query(
    'INSERT INTO order_events(order_id,actor_id,actor_name,action,details) VALUES($1,$2,$3,$4,$5)',
    [orderId, user.id, user.name, action, JSON.stringify(details)]
  );
}
// Match the displayed order reference exactly. Only phone-shaped queries
// should also match stripped phone digits (e.g. "Table 2" is not a phone).
export function orderSearchClause(
  params,
  search,
  { deliveryStaff = false } = {}
) {
  const reference = /^(?:order\s*)?#\s*(\d+)$/i.exec(search);
  if (reference) {
    params.push(reference[1].replace(/^0+(?=\d)/, ''));
    return `o.number::text=$${params.length}`;
  }
  params.push('%' + search.replace(/[\\%_]/g, '\\$&') + '%');
  const pos = `$${params.length}`;
  const fields = [
    'number::text',
    'customer_name',
    'customer_phone',
    'customer_alternate_phone',
    'table_name',
    'notes',
  ];
  if (deliveryStaff) fields.push('delivery_employee_name');
  const matches = fields.map((field) => `o.${field} ILIKE ${pos}`);
  if (/^[\d\s+().-]+$/.test(search) && /\d/.test(search)) {
    params.push(search.replace(/\D/g, ''));
    const phonePos = `$${params.length}`;
    matches.push(
      `strpos(regexp_replace(o.customer_phone,'[^0-9]','','g'),${phonePos})>0`,
      `strpos(regexp_replace(o.customer_alternate_phone,'[^0-9]','','g'),${phonePos})>0`
    );
  }
  return '(' + matches.join(' OR ') + ')';
}

export async function getOrderHistory(db, filters, customerId) {
  const params = [],
    clauses = [];
  const add = (sql, value) => {
    params.push(value);
    clauses.push(sql.replace('?', `$${params.length}`));
  };
  if (customerId) add('o.customer_id=?', customerId);
  if (filters.status === 'active')
    clauses.push("o.status IN ('open','preparing','ready')");
  else if (filters.status && filters.status !== 'all')
    add('o.status=?', filters.status);
  if (filters.type) add('o.type=?', filters.type);
  if (filters.paymentStatus) add('o.payment_status=?', filters.paymentStatus);
  if (filters.assignedTo === 'unassigned')
    clauses.push('o.assigned_to IS NULL');
  else if (filters.assignedTo) add('o.assigned_to=?', filters.assignedTo);
  if (filters.from)
    add(
      "o.created_at >= (?::date::timestamp AT TIME ZONE 'Asia/Kolkata')",
      filters.from
    );
  if (filters.to)
    add(
      "o.created_at < ((?::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')",
      filters.to
    );
  if (filters.search) clauses.push(orderSearchClause(params, filters.search));
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const total = Number(
    (await db.query(`SELECT count(*) AS count FROM orders o ${where}`, params))
      .rows[0].count
  );
  params.push(filters.pageSize, (filters.page - 1) * filters.pageSize);
  const ids = (
    await db.query(
      `SELECT o.id FROM orders o ${where} ORDER BY o.created_at DESC,o.number DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )
  ).rows.map((r) => r.id);
  const orders = ids.length
    ? await getOrders(db, { orderIds: ids, limit: filters.pageSize })
    : [];
  const byId = new Map(orders.map((o) => [o.id, o]));
  return {
    items: ids.map((id) => byId.get(id)),
    page: filters.page,
    pageSize: filters.pageSize,
    total,
    totalPages: Math.ceil(total / filters.pageSize),
  };
}
