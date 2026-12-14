import { pool } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
export async function getSettings(db = pool) {
  const { rows } = await db.query(
    'SELECT restaurant_name AS "restaurantName",address,phone,gst_number AS "gstNumber",currency,tax_rate_bps AS "taxRateBps",round_off_enabled AS "roundOffEnabled" FROM settings'
  );
  assert(
    rows[0],
    503,
    'Restaurant settings are missing. Run the database seed command.'
  );
  return rows[0];
}
export async function getCategories(db = pool) {
  return (await db.query('SELECT id,name,color FROM categories ORDER BY name'))
    .rows;
}
export async function getMenu(db = pool) {
  const { rows } =
    await db.query(`SELECT m.id,m.item_number AS "itemNumber",m.meal_options AS "mealOptions",m.category_id AS "categoryId",m.kitchen_id AS "kitchenId",k.name AS "kitchenName",m.name,m.description,m.price_cents AS "priceCents",m.is_veg AS "isVeg",m.available,m.emoji,m.short_code AS "shortCode",m.service_prices AS "servicePrices",
  COALESCE((SELECT json_agg(json_build_object('inventoryId',r.inventory_id,'quantity',r.quantity)) FROM recipes r WHERE r.menu_item_id=m.id),'[]'::json) AS recipe
  FROM menu_items m JOIN kitchens k ON k.id=m.kitchen_id WHERE NOT m.archived ORDER BY m.name`);
  const options = rows.length
    ? (
        await db.query(
          `SELECT o.id,o.menu_item_id,o.kind,o.name,o.price_cents AS "priceCents",o.available,o.service_prices AS "servicePrices",CASE WHEN o.inherit_recipe THEN NULL ELSE COALESCE((SELECT json_agg(json_build_object('inventoryId',r.inventory_id,'quantity',r.quantity)) FROM menu_option_recipes r WHERE r.option_id=o.id),'[]'::json) END AS recipe FROM menu_item_options o WHERE o.menu_item_id=ANY($1::uuid[]) ORDER BY o.created_at,o.id`,
          [rows.map((r) => r.id)]
        )
      ).rows
    : [];
  const byMenu = new Map();
  for (const { menu_item_id, kind, ...option } of options) {
    if (!byMenu.has(menu_item_id))
      byMenu.set(menu_item_id, { variants: [], addOns: [] });
    const group = byMenu.get(menu_item_id);
    if (kind === 'variant') group.variants.push(option);
    else {
      const { servicePrices, ...extra } = option;
      group.addOns.push(extra);
    }
  }
  return rows.map((row) => ({
    ...row,
    mealOptions: Object.fromEntries(
      ['combo', 'complimentary'].map((kind) => {
        const group = row.mealOptions[kind];
        return [
          kind,
          group
            ? {
                ...group,
                choices: group.choices.map((choice) => {
                  const dish = rows.find((m) => m.id === choice.menuItemId);
                  const variants =
                    byMenu.get(choice.menuItemId)?.variants || [];
                  const variant = variants.find(
                    (v) => v.id === choice.variantId
                  );
                  return {
                    ...choice,
                    name:
                      (dish?.name || 'Removed dish') +
                      (variant ? ` (${variant.name})` : ''),
                    available: !!(
                      dish?.available &&
                      !dish.mealOptions.combo &&
                      dish.id !== row.id &&
                      (variants.length ? variant?.available : !choice.variantId)
                    ),
                  };
                }),
              }
            : null,
        ];
      })
    ),
    requiresVariant: Boolean(byMenu.get(row.id)?.variants.length),
    ...(byMenu.get(row.id) || { variants: [], addOns: [] }),
  }));
}
export async function getPublicMenu(db = pool) {
  const rows = await getMenu(db);
  return rows
    .filter((r) => r.available)
    .map(({ recipe, available, variants, addOns, ...item }) => ({
      ...item,
      variants: variants
        .filter((o) => o.available)
        .map(({ recipe, ...option }) => option),
      addOns: addOns
        .filter((o) => o.available)
        .map(({ recipe, ...option }) => option),
    }));
}
export async function getTables(db = pool) {
  return (
    await db.query(`SELECT t.id,t.name,t.area,t.seats,t.assigned_to AS "assignedTo",u.name AS "assignedToName",CASE WHEN o.id IS NULL THEN 'available' ELSE 'occupied' END AS status,o.id AS "activeOrderId"
  FROM dining_tables t LEFT JOIN users u ON u.id=t.assigned_to LEFT JOIN LATERAL (SELECT candidate.id FROM orders candidate WHERE COALESCE(candidate.table_id,candidate.service_table_id)=t.id AND candidate.status IN ('open','preparing','ready') ORDER BY (candidate.table_id IS NOT NULL) DESC,candidate.created_at LIMIT 1) o ON true ORDER BY t.area,t.name`)
  ).rows;
}
export async function getCustomers(db = pool) {
  return (
    await db.query(`SELECT c.id,c.name,c.phone,c.email,c.alternate_phone AS "alternatePhone",c.address,c.notes,COUNT(o.id)::integer AS visits,COALESCE(SUM(o.total_cents),0)::bigint AS "totalSpentCents"
  FROM customers c LEFT JOIN orders o ON o.customer_id=c.id AND o.payment_status='paid' GROUP BY c.id ORDER BY c.name`)
  ).rows.map((r) => ({ ...r, totalSpentCents: Number(r.totalSpentCents) }));
}
export async function getInventory(db = pool) {
  return (
    await db.query(
      'SELECT id,name,unit,quantity,low_stock_threshold AS "lowStockThreshold",cost_cents AS "costCents" FROM inventory ORDER BY name'
    )
  ).rows.map((r) => ({
    ...r,
    quantity: Number(r.quantity),
    lowStockThreshold: Number(r.lowStockThreshold),
  }));
}
export async function getAssignableStaff(db = pool) {
  return (
    await db.query(
      'SELECT u.id,u.name,u.role,r.name AS "roleName" FROM users u JOIN access_roles r ON r.key=u.role WHERE u.active ORDER BY u.name'
    )
  ).rows;
}
