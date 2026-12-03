import { pool } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
// Shared by the queue and header counts. A ticket follows its current bill
// allocation after splitting/merging, rather than only its original order.
export const activeKotPredicate = `(k.status IN ('open','preparing') AND EXISTS(
  SELECT 1 FROM kot_items m JOIN order_items line ON line.id=m.order_item_id
  JOIN orders bill ON bill.id=line.order_id
  WHERE m.ticket_id=k.id AND line.voided_at IS NULL AND bill.status NOT IN ('cancelled','merged')
) OR k.status='ready' AND EXISTS(
  SELECT 1 FROM kot_items m JOIN order_items line ON line.id=m.order_item_id
  JOIN orders bill ON bill.id=line.order_id
  WHERE m.ticket_id=k.id AND line.voided_at IS NULL AND bill.payment_status='unpaid'
    AND bill.status IN ('open','preparing','ready')
))`;
function kotFilter({ orderIds, ticketId, status, kitchenId } = {}) {
  const params = [],
    where = [];
  if (orderIds) {
    params.push(orderIds);
    where.push(
      `k.id IN (
        SELECT original.id FROM kot_tickets original WHERE original.order_id=ANY($${params.length}::uuid[])
        UNION
        SELECT member.ticket_id FROM order_items line JOIN kot_items member ON member.order_item_id=line.id WHERE line.order_id=ANY($${params.length}::uuid[])
      )`
    );
  }
  if (ticketId) {
    params.push(ticketId);
    where.push(`k.id=$${params.length}`);
  }
  if (kitchenId) {
    params.push(kitchenId);
    where.push(`k.kitchen_id=$${params.length}`);
  }
  if (status === 'active') where.push(activeKotPredicate);
  else if (status && status !== 'all') {
    params.push(status);
    where.push(`k.status=$${params.length}`);
  }
  return { params, where: where.length ? 'WHERE ' + where.join(' AND ') : '' };
}
export async function getKots(db = pool, filters = {}) {
  if (filters.orderIds && !filters.orderIds.length) return [];
  const { params, where } = kotFilter(filters);
  const direction = filters.newestFirst ? 'DESC' : 'ASC';
  let pagination = '';
  if (filters.limit !== undefined) {
    params.push(filters.limit, filters.offset || 0);
    pagination = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
  }
  const { rows } = await db.query(
    `SELECT k.id,k.number,k.kitchen_id AS "kitchenId",k.kitchen_name AS "kitchenName",k.printer_key AS "printerKey",k.order_id AS "orderId",o.number AS "orderNumber",k.status,k.table_name AS "tableName",k.type,k.notes,o.assigned_to_name AS "assignedToName",k.created_at AS "createdAt",k.updated_at AS "updatedAt",k.created_by_name AS "createdByName",k.legacy,
    COALESCE((SELECT json_agg(json_build_object('id',i.id,'menuItemId',i.menu_item_id,'name',i.name,'quantity',i.quantity,'unitPriceCents',i.unit_price_cents,'totalCents',i.total_cents,'notes',i.notes,'billId',i.order_id,'billNumber',bill.number,'billStatus',bill.status,'voidedAt',i.voided_at,'voidReason',i.void_reason,'voidedBy',i.voided_by,'voidedByName',i.voided_by_name,'stockRestored',i.stock_restored) ORDER BY i.created_at,i.id) FROM kot_items ki JOIN order_items i ON i.id=ki.order_item_id JOIN orders bill ON bill.id=i.order_id WHERE ki.ticket_id=k.id),'[]'::json) AS items
    FROM kot_tickets k JOIN orders o ON o.id=k.order_id ${where} ORDER BY k.created_at ${direction},k.number ${direction}${pagination}`,
    params
  );
  return rows.map((r) => ({
    ...r,
    number: Number(r.number),
    orderNumber: Number(r.orderNumber),
  }));
}
export async function getKotPage(db, { status, kitchenId, page, pageSize }) {
  const { params, where } = kotFilter({ status, kitchenId });
  const total = Number(
    (await db.query(`SELECT count(*) FROM kot_tickets k ${where}`, params))
      .rows[0].count
  );
  const items = await getKots(db, {
    status,
    kitchenId,
    limit: pageSize,
    offset: (page - 1) * pageSize,
    newestFirst: ['all', 'ready', 'cancelled'].includes(status),
  });
  return {
    items,
    page,
    pageSize,
    total,
    totalPages: Math.ceil(total / pageSize),
  };
}
export async function createKot(db, order, itemIds, user) {
  assert(itemIds.length, 400, 'A kitchen ticket requires items.');
  // The order transaction already holds shared menu locks while pricing items.
  // Lock the kitchens as well so deactivation/renaming cannot change a batch
  // half-way through its immutable ticket and queue snapshots.
  const lines = (
    await db.query(
      `SELECT i.id,k.id AS "kitchenId",k.name AS "kitchenName",k.printer_key AS "printerKey",k.active
      FROM order_items i JOIN menu_items m ON m.id=i.menu_item_id JOIN kitchens k ON k.id=m.kitchen_id
      WHERE i.id=ANY($1::uuid[]) AND i.order_id=$2 ORDER BY k.id,i.id FOR SHARE OF k`,
      [itemIds, order.id]
    )
  ).rows;
  assert(
    lines.length === itemIds.length,
    409,
    'One or more items cannot be routed to a kitchen.'
  );
  const grouped = new Map();
  for (const line of lines) {
    assert(
      line.active,
      409,
      `${line.kitchenName} is inactive. Assign the items to an active kitchen.`
    );
    if (!grouped.has(line.kitchenId))
      grouped.set(line.kitchenId, { ...line, itemIds: [] });
    grouped.get(line.kitchenId).itemIds.push(line.id);
  }
  const { enqueueAutoKot, invalidateOrderPrints } =
    await import('../printing/printing.repository.js');
  await invalidateOrderPrints(db, order.id);
  const tickets = [];
  for (const kitchen of grouped.values()) {
    const ticket = (
      await db.query(
        'INSERT INTO kot_tickets(order_id,table_name,type,notes,created_by,created_by_name,kitchen_id,kitchen_name,printer_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,number,kitchen_id AS "kitchenId",kitchen_name AS "kitchenName",printer_key AS "printerKey"',
        [
          order.id,
          order.table_name,
          order.type,
          order.notes,
          user.id,
          user.name,
          kitchen.kitchenId,
          kitchen.kitchenName,
          kitchen.printerKey,
        ]
      )
    ).rows[0];
    await db.query(
      'INSERT INTO kot_items(ticket_id,order_item_id) SELECT $1,unnest($2::uuid[])',
      [ticket.id, kitchen.itemIds]
    );
    await enqueueAutoKot(db, ticket, user);
    tickets.push({ ...ticket, number: Number(ticket.number) });
  }
  // Keep the existing first-ticket fields for older callers; all new consumers
  // and the order audit have the complete list.
  return { ...tickets[0], tickets };
}
export async function syncOrderFromKots(db, orderId) {
  const { rows } = await db.query(
    "SELECT count(*) FILTER(WHERE status='open')::integer AS opened,count(*) FILTER(WHERE status='preparing')::integer AS preparing,count(*) FILTER(WHERE status='ready')::integer AS ready FROM (SELECT DISTINCT k.id,k.status FROM kot_tickets k JOIN kot_items m ON m.ticket_id=k.id JOIN order_items i ON i.id=m.order_item_id WHERE i.order_id=$1 AND i.voided_at IS NULL) tickets",
    [orderId]
  );
  const counts = rows[0],
    status = counts.opened ? 'open' : counts.preparing ? 'preparing' : 'ready';
  await db.query(
    "UPDATE orders SET status=$1,updated_at=now() WHERE id=$2 AND payment_status='unpaid' AND status IN ('open','preparing','ready')",
    [status, orderId]
  );
  return status;
}
