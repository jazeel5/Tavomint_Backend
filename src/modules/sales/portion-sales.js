import { csvCell } from '../cash/cash.routes.js';

// Only the portion name saved with the sold line is authoritative. Never infer
// a portion from today's menu, price, dish name, or a combo offer's label.
const portionSalesQuery = `
  WITH menu_scope AS (
    SELECT m.id AS menu_item_id,m.name AS item_name,m.short_code,m.category_id,
      c.name AS category_name,m.archived
    FROM menu_items m JOIN categories c ON c.id=m.category_id
    WHERE $4::uuid IS NULL OR m.category_id=$4::uuid
  ), eligible_lines AS (
    SELECT i.order_id,i.menu_item_id,i.quantity,i.name AS sold_name,i.base_name,
      i.is_complimentary,
      COALESCE(NULLIF(trim(i.variant_snapshot->>'name'),''),'No portion recorded') AS portion_name,
      CASE lower(trim(i.variant_snapshot->>'name'))
        WHEN 'qtr' THEN 1 WHEN 'quarter' THEN 1
        WHEN 'half' THEN 2 WHEN 'full' THEN 4 ELSE NULL
      END AS quarter_units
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
      $3::text='' OR strpos(lower(m.item_name),lower($3::text))>0
      OR strpos(lower(COALESCE(m.short_code,'')),lower($3::text))>0
      OR EXISTS (
        SELECT 1 FROM eligible_lines i WHERE i.menu_item_id=m.menu_item_id
          AND (strpos(lower(i.base_name),lower($3::text))>0
            OR strpos(lower(i.sold_name),lower($3::text))>0)
      )
    )
  ), filtered_lines AS (
    SELECT i.* FROM eligible_lines i JOIN matching_items m USING(menu_item_id)
  ), unconverted AS (
    SELECT menu_item_id,json_agg(json_build_object('name',portion_name,'quantity',quantity)
      ORDER BY portion_name) AS portions
    FROM (
      SELECT menu_item_id,portion_name,sum(quantity)::float8 AS quantity
      FROM filtered_lines WHERE quarter_units IS NULL AND NOT is_complimentary
      GROUP BY menu_item_id,portion_name
    ) grouped GROUP BY menu_item_id
  ), item_totals AS (
    SELECT m.menu_item_id AS "menuItemId",m.item_name AS "itemName",
      m.short_code AS "shortCode",m.category_id AS "categoryId",m.category_name AS "categoryName",
      COALESCE(array_agg(DISTINCT i.base_name ORDER BY i.base_name)
        FILTER (WHERE i.base_name IS NOT NULL),'{}'::text[]) AS "historicalNames",
      COALESCE(sum(i.quantity) FILTER (WHERE NOT i.is_complimentary AND i.quarter_units=1),0)::float8 AS "qtrQuantity",
      COALESCE(sum(i.quantity) FILTER (WHERE NOT i.is_complimentary AND i.quarter_units=2),0)::float8 AS "halfQuantity",
      COALESCE(sum(i.quantity) FILTER (WHERE NOT i.is_complimentary AND i.quarter_units=4),0)::float8 AS "fullQuantity",
      COALESCE(sum(i.quantity*i.quarter_units) FILTER (WHERE NOT i.is_complimentary),0)::float8/4 AS "fullEquivalent",
      COALESCE(sum(i.quantity) FILTER (WHERE NOT i.is_complimentary AND i.quarter_units IS NULL),0)::float8 AS "unconvertedQuantity",
      COALESCE(sum(i.quantity) FILTER (WHERE i.is_complimentary),0)::float8 AS "complimentaryQuantity",
      count(DISTINCT i.order_id)::integer AS "ordersCount"
    FROM matching_items m LEFT JOIN filtered_lines i USING(menu_item_id)
    GROUP BY m.menu_item_id,m.item_name,m.short_code,m.category_id,m.category_name
  )
  SELECT (
    SELECT json_build_object(
      'qtrQuantity',COALESCE(sum(quantity) FILTER (WHERE NOT is_complimentary AND quarter_units=1),0)::float8,
      'halfQuantity',COALESCE(sum(quantity) FILTER (WHERE NOT is_complimentary AND quarter_units=2),0)::float8,
      'fullQuantity',COALESCE(sum(quantity) FILTER (WHERE NOT is_complimentary AND quarter_units=4),0)::float8,
      'fullEquivalent',COALESCE(sum(quantity*quarter_units) FILTER (WHERE NOT is_complimentary),0)::float8/4,
      'unconvertedQuantity',COALESCE(sum(quantity) FILTER (WHERE NOT is_complimentary AND quarter_units IS NULL),0)::float8,
      'complimentaryQuantity',COALESCE(sum(quantity) FILTER (WHERE is_complimentary),0)::float8,
      'ordersCount',count(DISTINCT order_id)::integer
    ) FROM filtered_lines
  ) AS summary,
  (SELECT count(*)::integer FROM item_totals) AS "totalItems",
  COALESCE((
    SELECT json_agg(page_rows) FROM (
      SELECT t.*,COALESCE(u.portions,'[]'::json) AS "unconvertedPortions"
      FROM item_totals t LEFT JOIN unconverted u ON u.menu_item_id=t."menuItemId"
      ORDER BY "fullEquivalent" DESC,"itemName","menuItemId"
      LIMIT $6::integer OFFSET $7::integer
    ) page_rows
  ),'[]'::json) AS items
`;

export async function portionSalesReport(
  db,
  filters,
  { allRows = false } = {}
) {
  const { from, to, q, categoryId, serviceType, page, pageSize } = filters;
  const { rows } = await db.query(portionSalesQuery, [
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
    basis: 'paid',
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

export function portionSalesCsv(items) {
  const columns = [
    'Item ID',
    'Item',
    'Category (current)',
    'Historical item names',
    'Qtr sold',
    'Qtr in full portions',
    'Half sold',
    'Half in full portions',
    'Full sold',
    'Total full-equivalent sold',
    'Other portions (not converted)',
    'Other portion details',
    'Complimentary units (excluded)',
    'Paid bills',
  ];
  const rows = items.map((item) => [
    item.menuItemId,
    item.itemName,
    item.categoryName,
    item.historicalNames.join(' | '),
    item.qtrQuantity,
    item.qtrQuantity / 4,
    item.halfQuantity,
    item.halfQuantity / 2,
    item.fullQuantity,
    item.fullEquivalent,
    item.unconvertedQuantity,
    item.unconvertedPortions.map((p) => `${p.name}: ${p.quantity}`).join(' | '),
    item.complimentaryQuantity,
    item.ordersCount,
  ]);
  return `\uFEFF${[columns, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
