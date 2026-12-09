import { hasPermission } from '../access/permissions.js';
import { prepareMealItems } from './meal-offers.js';
import { createHash } from 'node:crypto';
import {
  assert,
  calculateTotals,
  calculateBillTotals,
  quantityMilli,
} from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { orderEvent, getOrder } from './orders.repository.js';
import { getSettings } from '../catalog/catalog.repository.js';
import { createKot } from '../kitchen/kitchen.repository.js';
export const requestHash = (value) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (key, v) =>
        (key === 'variantId' && v == null) ||
        (key === 'discountType' && v === 'amount') ||
        (key === 'discountPercentBps' && v === 0) ||
        (['addOnIds', 'comboChoices', 'complimentaryChoices'].includes(key) &&
          Array.isArray(v) &&
          !v.length)
          ? undefined
          : v
      )
    )
    .digest('hex');
export async function recordOrderAction(
  db,
  user,
  orderId,
  action,
  details = {}
) {
  await audit(db, user.id, action, 'order', orderId);
  await orderEvent(db, user, orderId, action, details);
}
export async function activeAssignment(db, userId) {
  if (!userId) return null;
  const user = (
    await db.query(
      'SELECT id,name FROM users WHERE id=$1 AND active FOR SHARE',
      [userId]
    )
  ).rows[0];
  assert(user, 400, 'Choose an active staff member for assignment.');
  return user;
}
export async function customerSnapshot(db, customerId) {
  if (!customerId)
    return {
      name: null,
      phone: null,
      alternatePhone: '',
      email: null,
      address: null,
      notes: null,
    };
  const customer = (
    await db.query(
      'SELECT name,phone,alternate_phone AS "alternatePhone",email,address,notes FROM customers WHERE id=$1 FOR SHARE',
      [customerId]
    )
  ).rows[0];
  assert(customer, 404, 'Customer not found.');
  return customer;
}
export async function lockTables(db, tableIds) {
  const ids = [...new Set(tableIds.filter(Boolean))].sort();
  const { rows } = await db.query(
    'SELECT id FROM dining_tables WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids]
  );
  assert(rows.length === ids.length, 404, 'Table not found.');
}
export async function assertFreeTable(db, tableId, excludeOrderId = null) {
  const { rows } = await db.query(
    "SELECT id FROM orders WHERE COALESCE(table_id,service_table_id)=$1 AND status IN ('open','preparing','ready') AND ($2::uuid IS NULL OR id<>$2)",
    [tableId, excludeOrderId]
  );
  assert(!rows.length, 409, 'This table already has an active order.');
}
export async function prepareItems(db, inputItems, type = 'dine_in') {
  return prepareMealItems(db, inputItems, type, prepareSingleItems);
}
async function prepareSingleItems(db, inputItems, type) {
  const ids = [...new Set(inputItems.map((i) => i.menuItemId))].sort();
  const { rows } = await db.query(
    'SELECT id,name,price_cents,service_prices,available,archived FROM menu_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [ids]
  );
  assert(
    rows.length === ids.length,
    404,
    'One or more menu items do not exist.'
  );
  const menu = new Map(rows.map((r) => [r.id, r]));
  for (const row of rows)
    assert(
      row.available && !row.archived,
      409,
      `${row.name} is currently unavailable.`
    );
  const recipeRows = (
    await db.query(
      'SELECT menu_item_id,inventory_id,quantity FROM recipes WHERE menu_item_id=ANY($1::uuid[])',
      [ids]
    )
  ).rows;
  const optionIds = [
    ...new Set(
      inputItems.flatMap((i) =>
        [i.variantId, ...(i.addOnIds || [])].filter(Boolean)
      )
    ),
  ].sort();
  // Read all choices after locking the parent menu items. Options are edited
  // under an exclusive parent lock, so required sizes and selected prices are
  // checked against the same menu configuration.
  const options = ids.length
    ? (
        await db.query(
          'SELECT * FROM menu_item_options WHERE menu_item_id=ANY($1::uuid[]) ORDER BY id',
          [ids]
        )
      ).rows
    : [];
  const optionRecipes = optionIds.length
    ? (
        await db.query(
          'SELECT option_id,inventory_id,quantity FROM menu_option_recipes WHERE option_id=ANY($1::uuid[])',
          [optionIds]
        )
      ).rows
    : [];
  const optionMap = new Map(options.map((o) => [o.id, o]));
  const requiresVariant = new Set(
    options.filter((o) => o.kind === 'variant').map((o) => o.menu_item_id)
  );
  const quantities = new Map();
  const items = inputItems.map((input) => {
    const item = menu.get(input.menuItemId);
    assert(
      !requiresVariant.has(item.id) || input.variantId,
      400,
      `Choose a size for ${item.name}.`
    );
    const choose = (optionId, kind) => {
      const option = optionMap.get(optionId);
      assert(
        option && option.menu_item_id === item.id && option.kind === kind,
        400,
        `A selected option does not belong to ${item.name}.`
      );
      assert(option.available, 409, `${option.name} is currently unavailable.`);
      return option;
    };
    const variant = input.variantId ? choose(input.variantId, 'variant') : null;
    const addOns = (input.addOnIds || []).map((optionId) =>
      choose(optionId, 'add_on')
    );
    const basePriceCents =
      (variant?.service_prices || item.service_prices)?.[type] ??
      variant?.price_cents ??
      item.price_cents;
    const variantSnapshot = variant
      ? { id: variant.id, name: variant.name, priceCents: basePriceCents }
      : null;
    const addonsSnapshot = addOns.map((o) => ({
      id: o.id,
      name: o.name,
      priceCents: o.price_cents,
    }));
    const unitPriceCents =
      basePriceCents + addOns.reduce((sum, o) => sum + o.price_cents, 0);
    assert(
      Number.isSafeInteger(unitPriceCents) && unitPriceCents <= 2147483647,
      400,
      'Selected item price is too large.'
    );
    let recipe =
      variant && !variant.inherit_recipe
        ? optionRecipes.filter((r) => r.option_id === variant.id)
        : recipeRows.filter((r) => r.menu_item_id === item.id);
    recipe = recipe.concat(
      optionRecipes.filter((r) => addOns.some((o) => o.id === r.option_id))
    );
    const stock = new Map();
    for (const r of recipe) {
      const q = quantityMilli(r.quantity) * input.quantity;
      stock.set(r.inventory_id, (stock.get(r.inventory_id) || 0) + q);
      quantities.set(r.inventory_id, (quantities.get(r.inventory_id) || 0) + q);
    }
    const optionNames = [variant?.name, ...addOns.map((o) => o.name)].filter(
      Boolean
    );
    return {
      ...input,
      baseName: item.name,
      basePriceCents,
      variant: variantSnapshot,
      addOns: addonsSnapshot,
      name:
        item.name +
        (optionNames.length ? ' (' + optionNames.join(', ') + ')' : ''),
      unitPriceCents,
      stock: [...stock].map(([inventoryId, quantity]) => ({
        inventoryId,
        quantity: quantity / 1000,
      })),
    };
  });
  return { items, quantities };
}
export async function consumeStock(db, orderId, quantities, actorId) {
  const ids = [...quantities.keys()].sort();
  if (!ids.length) return;
  const { rows } = await db.query(
    'SELECT id,name,quantity FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids]
  );
  for (const stock of rows)
    assert(
      quantityMilli(stock.quantity) >= quantities.get(stock.id),
      409,
      `Insufficient stock for ${stock.name}.`
    );
  for (const stock of rows) {
    const consumed = quantities.get(stock.id) / 1000;
    await db.query('UPDATE inventory SET quantity=quantity-$1 WHERE id=$2', [
      consumed,
      stock.id,
    ]);
    await db.query(
      'INSERT INTO order_stock(order_id,inventory_id,quantity) VALUES($1,$2,$3) ON CONFLICT(order_id,inventory_id) DO UPDATE SET quantity=order_stock.quantity+EXCLUDED.quantity',
      [orderId, stock.id, consumed]
    );
    await db.query(
      'INSERT INTO inventory_movements(inventory_id,quantity,reason,order_id,actor_id) VALUES($1,$2,$3,$4,$5)',
      [stock.id, -consumed, 'Order ingredients', orderId, actorId]
    );
  }
}
export async function insertItems(db, orderId, items) {
  const ids = [];
  for (const item of items) {
    const result = await db.query(
      'INSERT INTO order_items(order_id,origin_order_id,menu_item_id,name,quantity,unit_price_cents,total_cents,notes,stock_recorded,base_name,base_price_cents,variant_snapshot,addons_snapshot,meal_snapshot,is_complimentary) VALUES($1,$1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10,$11,$12,$13) RETURNING id',
      [
        orderId,
        item.menuItemId,
        item.name,
        item.quantity,
        item.unitPriceCents,
        item.quantity * item.unitPriceCents,
        item.notes,
        item.baseName,
        item.basePriceCents,
        item.variant ? JSON.stringify(item.variant) : null,
        JSON.stringify(item.addOns || []),
        item.meal ? JSON.stringify(item.meal) : null,
        !!item.isComplimentary,
      ]
    );
    ids.push(result.rows[0].id);
    for (const stock of item.stock || [])
      await db.query(
        'INSERT INTO order_item_stock(order_item_id,inventory_id,quantity) VALUES($1,$2,$3)',
        [result.rows[0].id, stock.inventoryId, stock.quantity]
      );
  }
  return ids;
}

export async function createOrder(
  db,
  v,
  user,
  { draftId, roundOffEnabled } = {}
) {
  assert(
    hasPermission(user, 'orders.discount') ||
      (v.discountCents === 0 && !v.discountPercentBps),
    403,
    'A cashier or manager must authorize manual discounts.'
  );
  const hash = requestHash(v);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${user.id}:${v.idempotencyKey}`,
  ]);
  const previous = await db.query(
    'SELECT id,request_hash FROM orders WHERE created_by=$1 AND idempotency_key=$2',
    [user.id, v.idempotencyKey]
  );
  if (previous.rowCount) {
    assert(
      previous.rows[0].request_hash === hash,
      409,
      'This request key was already used with different order details.'
    );
    return { order: await getOrder(previous.rows[0].id, db), replay: true };
  }
  let table = null;
  if (v.tableId) {
    await lockTables(db, [v.tableId]);
    await assertFreeTable(db, v.tableId);
    table = (
      await db.query('SELECT name,assigned_to FROM dining_tables WHERE id=$1', [
        v.tableId,
      ])
    ).rows[0];
  }
  let assignedId = v.assignedTo;
  if (assignedId === undefined && table?.assigned_to) {
    const active = (
      await db.query('SELECT active FROM users WHERE id=$1', [
        table.assigned_to,
      ])
    ).rows[0];
    if (active?.active) assignedId = table.assigned_to;
  }
  const assigned = await activeAssignment(db, assignedId);
  const customer = await customerSnapshot(db, v.customerId);
  const { items, quantities } = await prepareItems(db, v.items, v.type);
  const settings = await getSettings(db);
  let coupon = null,
    discountCents = v.discountCents;
  if (v.couponCode) {
    assert(
      v.discountCents === 0 && v.discountType !== 'percent',
      400,
      'A coupon cannot be combined with a manual discount.'
    );
    const { applyCoupon } = await import('../operations/operations.routes.js');
    coupon = await applyCoupon(
      db,
      v.couponCode,
      calculateTotals(items, 0, 0).subtotalCents
    );
    discountCents = coupon.discountCents;
  }
  const discountType = v.discountType || 'amount',
    discountPercentBps = v.discountPercentBps || 0;
  const totals = calculateBillTotals(
    items,
    { discountCents, discountType, discountPercentBps },
    settings.taxRateBps,
    { roundOffEnabled: roundOffEnabled ?? settings.roundOffEnabled ?? true }
  );
  const { rows } = await db.query(
    'INSERT INTO orders(type,table_id,customer_id,subtotal_cents,discount_cents,tax_cents,total_cents,tax_rate_bps,notes,created_by,idempotency_key,request_hash,table_name,customer_name,customer_phone,customer_email,customer_address,customer_notes,assigned_to,assigned_to_name,coupon_code,customer_alternate_phone,discount_type,discount_percent_bps,round_off_enabled,round_off_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING *',
    [
      v.type,
      v.tableId || null,
      v.customerId || null,
      totals.subtotalCents,
      totals.discountCents,
      totals.taxCents,
      totals.totalCents,
      settings.taxRateBps,
      v.notes,
      user.id,
      v.idempotencyKey,
      hash,
      table?.name || null,
      customer.name,
      customer.phone,
      customer.email,
      customer.address,
      customer.notes,
      assigned?.id || null,
      assigned?.name || null,
      coupon?.code || null,
      customer.alternatePhone,
      discountType,
      discountPercentBps,
      totals.roundOffEnabled,
      totals.roundOffCents,
    ]
  );
  const order = rows[0];
  if (coupon) {
    const { consumeCoupon } =
      await import('../operations/operations.routes.js');
    await consumeCoupon(db, coupon.couponId, order.id, user.id);
  }
  await consumeStock(db, order.id, quantities, user.id);
  const itemIds = await insertItems(db, order.id, items);
  const ticket = await createKot(db, order, itemIds, user);
  await recordOrderAction(db, user, order.id, 'order.created', {
    type: v.type,
    tableName: table?.name || null,
    assignedTo: assigned?.id || null,
    assignedToName: assigned?.name || null,
    kotId: ticket.id,
    kotNumber: ticket.number,
    tickets: ticket.tickets,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    ...(draftId ? { draftId } : {}),
    ...(coupon ? { couponCode: coupon.code, discountCents } : {}),
  });
  return { order: await getOrder(order.id, db), replay: false };
}
