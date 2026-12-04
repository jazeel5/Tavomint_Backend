import { pool } from '../../db/pool.js';
import { activeKotPredicate } from '../kitchen/kitchen.repository.js';

export async function getServiceSummary(
  db = pool,
  { kitchenOnly = false } = {}
) {
  // One statement gives every badge the same database snapshot. Counts do not
  // hydrate orders/items or inherit the order-list display limit.
  const frontDesk = kitchenOnly
    ? ''
    : `,
    (SELECT count(*)::integer FROM orders
      WHERE status IN ('open','preparing','ready')) AS "activeOrders",
    (SELECT count(*)::integer FROM order_drafts
      WHERE status='held') AS "heldOrders",
    (SELECT count(*)::integer FROM dining_tables) AS "totalTables",
    (SELECT count(*)::integer FROM dining_tables t WHERE NOT EXISTS (
      SELECT 1 FROM orders o
      WHERE COALESCE(o.table_id,o.service_table_id)=t.id
        AND o.status IN ('open','preparing','ready')
    )) AS "availableTables"`;
  const { rows } = await db.query(`SELECT
    count(*)::integer AS "activeKots",
    (SELECT count(*)::integer FROM orders WHERE fulfillment_status IN ('new','preparing','ready','out_for_delivery') AND status NOT IN ('cancelled','merged') AND payment_status<>'refunded') AS "liveOrders",
    count(*) FILTER (WHERE k.status='ready')::integer AS "readyKots",
    statement_timestamp() AS "updatedAt"${frontDesk}
    FROM kot_tickets k WHERE ${activeKotPredicate}`);
  return rows[0];
}
