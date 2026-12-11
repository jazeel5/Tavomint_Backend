import { Router } from 'express';
import { z } from 'zod';
import { operate } from '../auth/auth.js';
import { pool } from '../../db/pool.js';
import { reportDates, csvCell } from '../cash/cash.routes.js';
import { id } from '../../shared/validation.js';
import { portionSalesReport, portionSalesCsv } from './portion-sales.js';

export const salesRouter = Router();

const positiveQueryInteger = (fallback, maximum) =>
  z
    .string()
    .regex(/^[1-9]\d*$/, 'Use a positive whole number.')
    .transform(Number)
    .pipe(z.number().int().max(maximum))
    .optional()
    .transform((value) => value ?? fallback);

const salesQuerySchema = z
  .object({
    from: z
      .string()
      .refine(
        (value) => !value.startsWith('0000-'),
        'Choose a valid start date.'
      )
      .optional(),
    to: z
      .string()
      .refine((value) => !value.startsWith('0000-'), 'Choose a valid end date.')
      .optional(),
    q: z
      .string()
      .trim()
      .max(120)
      .refine(
        (value) => !value.includes('\u0000'),
        'Search text contains an unsupported character.'
      )
      .default(''),
    categoryId: id
      .or(z.literal(''))
      .optional()
      .transform((value) => value || null),
    serviceType: z
      .enum(['dine_in', 'takeaway', 'delivery', ''])
      .optional()
      .transform((value) => value || null),
    page: positiveQueryInteger(1, 1000000),
    pageSize: positiveQueryInteger(25, 100),
  })
  .strict();

export function salesFilters(query = {}) {
  const filters = salesQuerySchema.parse(query);
  return { ...filters, ...reportDates(filters) };
}

// Each order line belongs to its current bill after a split or merge. Reading
// order_items directly avoids replaying origin KOTs or merged bill snapshots.
// Start from the current menu so items with no sales remain visible. Archived
// items appear only when they have qualifying sales in the selected period.
// One SQL statement keeps the totals and page in the same database snapshot.
const salesQuery = `
  WITH menu_scope AS (
    SELECT m.id AS menu_item_id, m.name AS item_name, m.short_code,
      m.category_id, c.name AS category_name, m.archived
    FROM menu_items m
    JOIN categories c ON c.id=m.category_id
    WHERE $4::uuid IS NULL OR m.category_id=$4::uuid
  ), eligible_lines AS (
    SELECT i.order_id, i.menu_item_id, i.quantity, i.total_cents,
      i.name AS sold_name, i.base_name
    FROM order_items i
    JOIN orders o ON o.id=i.order_id
    JOIN menu_scope m ON m.menu_item_id=i.menu_item_id
    WHERE i.voided_at IS NULL AND o.payment_status='paid' AND o.status='completed'
      AND o.settled_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')
      AND o.settled_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')
      AND ($5::text IS NULL OR o.type=$5::text)
  ), matching_items AS (
    SELECT m.* FROM menu_scope m
    WHERE (NOT m.archived OR EXISTS (
      SELECT 1 FROM eligible_lines i WHERE i.menu_item_id=m.menu_item_id
    )) AND (
      $3::text=''
      OR strpos(lower(m.item_name),lower($3::text))>0
      OR strpos(lower(COALESCE(m.short_code,'')),lower($3::text))>0
      OR EXISTS (
        SELECT 1 FROM eligible_lines i
        WHERE i.menu_item_id=m.menu_item_id AND (
          strpos(lower(i.base_name),lower($3::text))>0
          OR strpos(lower(i.sold_name),lower($3::text))>0
        )
      )
    )
  ), filtered_lines AS (
    SELECT i.* FROM eligible_lines i
    JOIN matching_items m USING(menu_item_id)
  ), item_totals AS (
    SELECT m.menu_item_id AS "menuItemId", m.item_name AS "itemName",
      m.short_code AS "shortCode", m.category_id AS "categoryId",
      m.category_name AS "categoryName",
      COALESCE(
        array_agg(DISTINCT i.base_name ORDER BY i.base_name)
          FILTER (WHERE i.base_name IS NOT NULL),
        '{}'::text[]
      ) AS "historicalNames",
      COALESCE(sum(i.quantity),0)::float8 AS quantity,
      count(DISTINCT i.order_id)::integer AS "ordersCount",
      COALESCE(sum(i.total_cents),0)::float8 AS "itemSalesCents"
    FROM matching_items m
    LEFT JOIN filtered_lines i USING(menu_item_id)
    GROUP BY m.menu_item_id,m.item_name,m.short_code,m.category_id,m.category_name
  )
  SELECT (
    SELECT json_build_object(
      'unitsSold',COALESCE(sum(quantity),0)::float8,
      'ordersCount',count(DISTINCT order_id)::integer,
      'distinctItems',count(DISTINCT menu_item_id)::integer,
      'itemSalesCents',COALESCE(sum(total_cents),0)::float8
    ) FROM filtered_lines
  ) AS summary,
  (SELECT count(*)::integer FROM item_totals) AS "totalItems",
  COALESCE((
    SELECT json_agg(page_rows) FROM (
      SELECT * FROM item_totals
      ORDER BY quantity DESC,"itemName","menuItemId"
      LIMIT $6::integer OFFSET $7::integer
    ) page_rows
  ),'[]'::json) AS items
`;

export async function itemSalesReport(db, filters, { allRows = false } = {}) {
  const { from, to, q, categoryId, serviceType, page, pageSize } = filters;
  const { rows } = await db.query(salesQuery, [
    from,
    to,
    q,
    categoryId,
    serviceType,
    allRows ? null : pageSize,
    allRows ? 0 : (page - 1) * pageSize,
  ]);
  const { summary, items, totalItems } = rows[0];
  return {
    from,
    to,
    timeZone: 'Asia/Kolkata',
    filters: { q, categoryId, serviceType },
    summary,
    items,
    pagination: {
      page,
      pageSize,
      totalItems,
      totalPages: Math.ceil(totalItems / pageSize),
    },
  };
}

export function salesCsv(items) {
  const columns = [
    'Item ID',
    'Item',
    'Short code',
    'Category ID (current)',
    'Category (current)',
    'Historical item names',
    'Units sold (all variants)',
    'Paid bills',
    'Item sales before order discount and tax (INR)',
  ];
  const rows = items.map((item) => [
    item.menuItemId,
    item.itemName,
    item.shortCode,
    item.categoryId,
    item.categoryName,
    item.historicalNames.join(' | '),
    item.quantity,
    item.ordersCount,
    (item.itemSalesCents / 100).toFixed(2),
  ]);
  return `\uFEFF${[columns, ...rows]
    .map((row) => row.map(csvCell).join(','))
    .join('\r\n')}\r\n`;
}

salesRouter.get('/reports/sales-items', operate, async (req, res) => {
  res.json(await itemSalesReport(pool, salesFilters(req.query)));
});

salesRouter.get('/reports/sales-items.csv', operate, async (req, res) => {
  const filters = salesFilters(req.query);
  const report = await itemSalesReport(pool, filters, { allRows: true });
  res
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set(
      'Content-Disposition',
      `attachment; filename="tavomint-item-sales-${filters.from}-${filters.to}.csv"`
    )
    .send(salesCsv(report.items));
});

salesRouter.get('/reports/portion-sales', operate, async (req, res) => {
  res.json(await portionSalesReport(pool, salesFilters(req.query)));
});

salesRouter.get('/reports/portion-sales.csv', operate, async (req, res) => {
  const filters = salesFilters(req.query);
  const report = await portionSalesReport(pool, filters, { allRows: true });
  res
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set(
      'Content-Disposition',
      `attachment; filename="tavomint-portion-sales-${filters.from}-${filters.to}.csv"`
    )
    .send(portionSalesCsv(report.items));
});
