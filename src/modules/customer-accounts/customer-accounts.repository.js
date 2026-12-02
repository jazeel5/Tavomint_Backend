import { pool } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
export const creditSelect = `SELECT c.id,c.order_id AS "orderId",o.number AS "orderNumber",c.customer_id AS "customerId",c.total_cents AS "totalCents",COALESCE((SELECT sum(r.amount_cents) FROM customer_account_receipts r WHERE r.credit_order_id=c.id AND r.voided_at IS NULL),0)::bigint AS "collectedCents",c.status,c.notes,to_char(c.due_on,'YYYY-MM-DD') AS "dueOn",c.created_at AS "createdAt",c.created_by_name AS "createdByName",c.void_reason AS "voidReason" FROM customer_credit_orders c JOIN orders o ON o.id=c.order_id`;
export function creditView(row) {
  const collectedCents = Number(row.collectedCents);
  return {
    ...row,
    orderNumber: Number(row.orderNumber),
    collectedCents,
    outstandingCents:
      row.status === 'open' ? row.totalCents - collectedCents : 0,
  };
}
export async function getCreditBills(db = pool, orderIds) {
  if (!orderIds.length) return [];
  return (
    await db.query(`${creditSelect} WHERE c.order_id=ANY($1::uuid[])`, [
      orderIds,
    ])
  ).rows.map(creditView);
}
export const receiptSelect = `SELECT r.id,r.number,c.order_id AS "orderId",o.number AS "orderNumber",c.customer_id AS "customerId",c.status AS "billStatus",r.amount_cents AS "amountCents",r.method,r.reference,r.notes,r.created_at AS "createdAt",r.created_by_name AS "createdByName",(r.voided_at IS NOT NULL) AS voided,r.void_reason AS "voidReason",r.voided_at AS "voidedAt",(c.status='refunded' AND r.voided_at IS NULL) AS refunded FROM customer_account_receipts r JOIN customer_credit_orders c ON c.id=r.credit_order_id JOIN orders o ON o.id=c.order_id`;
export const receiptView = (row) => ({
  ...row,
  number: Number(row.number),
  orderNumber: Number(row.orderNumber),
});
export async function getReceipt(db, receiptId) {
  const row = (await db.query(`${receiptSelect} WHERE r.id=$1`, [receiptId]))
    .rows[0];
  assert(row, 404, 'Customer receipt not found.');
  return receiptView(row);
}
export async function accountSummary(db, customerId) {
  const row = (
    await db.query(
      `SELECT COALESCE(sum(c.total_cents) FILTER(WHERE c.status IN ('open','paid')),0)::bigint AS "chargedCents",COALESCE(sum(COALESCE(r.collected,0)) FILTER(WHERE c.status IN ('open','paid')),0)::bigint AS "collectedCents",count(*) FILTER(WHERE c.status='open')::integer AS "openBillsCount" FROM customer_credit_orders c LEFT JOIN LATERAL(SELECT sum(amount_cents) AS collected FROM customer_account_receipts WHERE credit_order_id=c.id AND voided_at IS NULL)r ON true WHERE c.customer_id=$1`,
      [customerId]
    )
  ).rows[0];
  const chargedCents = Number(row.chargedCents),
    collectedCents = Number(row.collectedCents);
  return {
    chargedCents,
    collectedCents,
    outstandingCents: chargedCents - collectedCents,
    openBillsCount: row.openBillsCount,
  };
}
