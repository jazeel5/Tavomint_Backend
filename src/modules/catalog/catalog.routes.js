import { hasPermission } from '../access/permissions.js';
import { Router } from 'express';
import { pool, transaction } from '../../db/pool.js';
import { manage, operate, serve, roles, csrfToken } from '../auth/auth.js';
import { schemas, parse, id } from '../../shared/validation.js';
import { assert, quantityMilli } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import {
  getSettings,
  getCategories,
  getMenu,
  getTables,
  getCustomers,
  getInventory,
  getAssignableStaff,
} from './catalog.repository.js';
import { getOrderHistory } from '../orders/orders.repository.js';
import { activeAssignment } from '../orders/order.service.js';
import { mergeCustomerContact } from './customer-contact.js';
import {
  createKitchenSchema,
  updateKitchenSchema,
  getKitchens,
  kitchenColumns,
  lockKitchenConfiguration,
} from '../kitchen/kitchens.js';
export const catalogRouter = Router();
catalogRouter.get('/bootstrap', async (req, res) => {
  const [
    settings,
    categories,
    menuItems,
    tables,
    customers,
    inventory,
    assignableStaff,
    kitchens,
  ] = await Promise.all([
    getSettings(),
    hasPermission(req.user, 'menu.view') ? getCategories() : [],
    hasPermission(req.user, 'menu.view') ? getMenu() : [],
    hasPermission(req.user, 'orders.view') ? getTables() : [],
    hasPermission(req.user, 'customers.manage') ? getCustomers() : [],
    hasPermission(req.user, 'inventory.view') ? getInventory() : [],
    hasPermission(req.user, 'orders.view') ? getAssignableStaff() : [],
    hasPermission(req.user, 'menu.view') ? getKitchens() : [],
  ]);
  res.json({
    user: req.user,
    csrfToken: csrfToken(req),
    settings,
    categories,
    menuItems,
    tables,
    customers,
    inventory,
    assignableStaff,
    kitchens,
  });
});
catalogRouter.get('/kitchens', async (req, res) =>
  res.json(await getKitchens())
);
catalogRouter.post('/kitchens', manage, async (req, res) => {
  const v = parse(createKitchenSchema, req.body);
  const kitchen = await transaction(async (db) => {
    await lockKitchenConfiguration(db);
    assert(
      !(
        await db.query(
          'SELECT 1 FROM kitchens WHERE lower(btrim(name))=lower($1) OR printer_key=$2',
          [v.name, v.printerKey]
        )
      ).rowCount,
      409,
      'That kitchen name or printer key is already in use.'
    );
    const row = (
      await db.query(
        `INSERT INTO kitchens(name,printer_key) VALUES($1,$2) RETURNING ${kitchenColumns}`,
        [v.name, v.printerKey]
      )
    ).rows[0];
    await audit(db, req.user.id, 'kitchen.created', 'kitchen', row.id);
    return row;
  });
  res.status(201).json(kitchen);
});
catalogRouter.put('/kitchens/:id', manage, async (req, res) => {
  const kitchenId = parse(id, req.params.id),
    v = parse(updateKitchenSchema, req.body);
  const kitchen = await transaction(async (db) => {
    await lockKitchenConfiguration(db);
    const current = (
      await db.query('SELECT * FROM kitchens WHERE id=$1 FOR UPDATE', [
        kitchenId,
      ])
    ).rows[0];
    assert(current, 404, 'Kitchen not found.');
    assert(
      v.active || !current.is_default,
      409,
      'The default kitchen must remain active.'
    );
    if (!v.active)
      assert(
        !(
          await db.query(
            'SELECT 1 FROM menu_items WHERE kitchen_id=$1 AND NOT archived LIMIT 1',
            [kitchenId]
          )
        ).rowCount,
        409,
        'Move this kitchen’s menu items to another active kitchen before deactivating it.'
      );
    assert(
      !(
        await db.query(
          'SELECT 1 FROM kitchens WHERE lower(btrim(name))=lower($1) AND id<>$2',
          [v.name, kitchenId]
        )
      ).rowCount,
      409,
      'That kitchen name is already in use.'
    );
    const row = (
      await db.query(
        `UPDATE kitchens SET name=$1,active=$2,updated_at=now() WHERE id=$3 RETURNING ${kitchenColumns}`,
        [v.name, v.active, kitchenId]
      )
    ).rows[0];
    await audit(db, req.user.id, 'kitchen.updated', 'kitchen', kitchenId);
    return row;
  });
  res.json(kitchen);
});
catalogRouter.get('/categories', async (req, res) =>
  res.json(await getCategories())
);
catalogRouter.get('/menu-items', async (req, res) => res.json(await getMenu()));
catalogRouter.get('/tables', async (req, res) => res.json(await getTables()));
catalogRouter.get('/customers', serve, async (req, res) =>
  res.json(await getCustomers())
);
catalogRouter.get('/inventory', operate, async (req, res) =>
  res.json(await getInventory())
);
catalogRouter.post('/categories', manage, async (req, res) => {
  const v = parse(schemas.category, req.body);
  const result = await transaction(async (db) => {
    const { rows } = await db.query(
      'INSERT INTO categories(name,color) VALUES($1,$2) RETURNING id,name,color',
      [v.name, v.color]
    );
    await audit(db, req.user.id, 'category.created', 'category', rows[0].id);
    return rows[0];
  });
  res.status(201).json(result);
});
catalogRouter.put('/categories/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.category, req.body);
  const result = await transaction(async (db) => {
    const { rows } = await db.query(
      'UPDATE categories SET name=$1,color=$2 WHERE id=$3 RETURNING id,name,color',
      [v.name, v.color, itemId]
    );
    assert(rows[0], 404, 'Category not found.');
    await audit(db, req.user.id, 'category.updated', 'category', itemId);
    return rows[0];
  });
  res.json(result);
});
catalogRouter.delete('/categories/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id);
  await transaction(async (db) => {
    const result = await db.query('DELETE FROM categories WHERE id=$1', [
      itemId,
    ]);
    assert(result.rowCount, 404, 'Category not found.');
    await audit(db, req.user.id, 'category.deleted', 'category', itemId);
  });
  res.json({ ok: true });
});
async function saveMenu(db, v, itemId) {
  await lockKitchenConfiguration(db);
  let kitchenId = v.kitchenId;
  if (itemId) {
    const current = (
      await db.query(
        'SELECT kitchen_id,short_code FROM menu_items WHERE id=$1 AND NOT archived FOR UPDATE',
        [itemId]
      )
    ).rows[0];
    assert(current, 404, 'Menu item not found.');
    kitchenId ??= current.kitchen_id;
    // Older clients omit the code when editing the item's other details.
    if (v.shortCode === undefined) v.shortCode = current.short_code;
  }
  const kitchen = (
    await db.query(
      'SELECT id,active FROM kitchens WHERE id=COALESCE($1::uuid,default_kitchen_id()) FOR SHARE',
      [kitchenId || null]
    )
  ).rows[0];
  assert(kitchen?.active, 400, 'Choose an active kitchen for this menu item.');
  assert(
    new Set(v.recipe.map((r) => r.inventoryId)).size === v.recipe.length,
    400,
    'An ingredient can appear only once in a recipe.'
  );
  if (itemId) {
    const result = await db.query(
      'UPDATE menu_items SET category_id=$1,name=$2,description=$3,price_cents=$4,is_veg=$5,available=$6,emoji=$7,kitchen_id=$9,short_code=$10 WHERE id=$8 AND NOT archived RETURNING id',
      [
        v.categoryId,
        v.name,
        v.description,
        v.priceCents,
        v.isVeg,
        v.available,
        v.emoji,
        itemId,
        kitchen.id,
        v.shortCode,
      ]
    );
    assert(result.rowCount, 404, 'Menu item not found.');
    await db.query('DELETE FROM recipes WHERE menu_item_id=$1', [itemId]);
  } else {
    const result = await db.query(
      'INSERT INTO menu_items(category_id,name,description,price_cents,is_veg,available,emoji,kitchen_id,short_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [
        v.categoryId,
        v.name,
        v.description,
        v.priceCents,
        v.isVeg,
        v.available,
        v.emoji,
        kitchen.id,
        v.shortCode ?? null,
      ]
    );
    itemId = result.rows[0].id;
  }
  for (const r of v.recipe)
    await db.query(
      'INSERT INTO recipes(menu_item_id,inventory_id,quantity) VALUES($1,$2,$3)',
      [itemId, r.inventoryId, r.quantity]
    );
  return (await getMenu(db)).find((r) => r.id === itemId);
}
catalogRouter.post('/menu-items', manage, async (req, res) => {
  const v = parse(schemas.menu, req.body);
  const result = await transaction(async (db) => {
    const item = await saveMenu(db, v);
    await audit(db, req.user.id, 'menu.created', 'menu_item', item.id);
    return item;
  });
  res.status(201).json(result);
});
catalogRouter.put('/menu-items/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.menu, req.body);
  const result = await transaction(async (db) => {
    const item = await saveMenu(db, v, itemId);
    await audit(db, req.user.id, 'menu.updated', 'menu_item', item.id);
    return item;
  });
  res.json(result);
});
catalogRouter.patch(
  '/menu-items/:id/availability',
  roles('admin', 'manager', 'kitchen'),
  async (req, res) => {
    const itemId = parse(id, req.params.id),
      v = parse(schemas.availability, req.body);
    const result = await transaction(async (db) => {
      const result = await db.query(
        'UPDATE menu_items SET available=$1 WHERE id=$2 AND NOT archived RETURNING id',
        [v.available, itemId]
      );
      assert(result.rowCount, 404, 'Menu item not found.');
      await audit(
        db,
        req.user.id,
        'menu.availability_changed',
        'menu_item',
        itemId
      );
      return (await getMenu(db)).find((r) => r.id === itemId);
    });
    res.json(result);
  }
);
catalogRouter.delete('/menu-items/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id);
  await transaction(async (db) => {
    const result = await db.query(
      'UPDATE menu_items SET archived=true,available=false WHERE id=$1 AND NOT archived RETURNING id',
      [itemId]
    );
    assert(result.rowCount, 404, 'Menu item not found.');
    await audit(db, req.user.id, 'menu.archived', 'menu_item', itemId);
  });
  res.json({ ok: true });
});
catalogRouter.post('/tables', manage, async (req, res) => {
  const v = parse(schemas.table, req.body);
  const result = await transaction(async (db) => {
    const result = await db.query(
      'INSERT INTO dining_tables(name,area,seats,assigned_to) VALUES($1,$2,$3,$4) RETURNING id',
      [
        v.name,
        v.area,
        v.seats,
        (await activeAssignment(db, v.assignedTo))?.id || null,
      ]
    );
    const itemId = result.rows[0].id;
    await audit(db, req.user.id, 'table.created', 'table', itemId);
    return (await getTables(db)).find((t) => t.id === itemId);
  });
  res.status(201).json(result);
});
catalogRouter.put('/tables/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.table, req.body);
  const result = await transaction(async (db) => {
    if (v.assignedTo !== undefined) await activeAssignment(db, v.assignedTo);
    const result = await db.query(
      'UPDATE dining_tables SET name=$1,area=$2,seats=$3,assigned_to=CASE WHEN $5 THEN $6::uuid ELSE assigned_to END WHERE id=$4 RETURNING id',
      [
        v.name,
        v.area,
        v.seats,
        itemId,
        v.assignedTo !== undefined,
        v.assignedTo || null,
      ]
    );
    assert(result.rowCount, 404, 'Table not found.');
    await audit(db, req.user.id, 'table.updated', 'table', itemId);
    return (await getTables(db)).find((t) => t.id === itemId);
  });
  res.json(result);
});
catalogRouter.delete('/tables/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id);
  await transaction(async (db) => {
    const result = await db.query(
      'SELECT id FROM dining_tables WHERE id=$1 FOR UPDATE',
      [itemId]
    );
    assert(result.rowCount, 404, 'Table not found.');
    const active = await db.query(
      "SELECT id FROM orders WHERE COALESCE(table_id,service_table_id)=$1 AND status IN ('open','preparing','ready')",
      [itemId]
    );
    assert(!active.rowCount, 409, 'An occupied table cannot be deleted.');
    await db.query('DELETE FROM dining_tables WHERE id=$1', [itemId]);
    await audit(db, req.user.id, 'table.deleted', 'table', itemId);
  });
  res.json({ ok: true });
});
catalogRouter.post('/customers', serve, async (req, res) => {
  const v = parse(schemas.customer, req.body);
  const result = await transaction(async (db) => {
    const contact = mergeCustomerContact(v);
    const { rows } = await db.query(
      'INSERT INTO customers(name,phone,email,alternate_phone,address,notes) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,phone,email,alternate_phone AS "alternatePhone",address,notes',
      [
        v.name,
        v.phone,
        contact.email,
        contact.alternatePhone,
        v.address || '',
        v.notes || '',
      ]
    );
    await audit(db, req.user.id, 'customer.created', 'customer', rows[0].id);
    return { ...rows[0], visits: 0, totalSpentCents: 0 };
  });
  res.status(201).json(result);
});
catalogRouter.put('/customers/:id', serve, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.customer, req.body);
  const result = await transaction(async (db) => {
    const current = (
      await db.query(
        'SELECT email,alternate_phone AS "alternatePhone" FROM customers WHERE id=$1 FOR UPDATE',
        [itemId]
      )
    ).rows[0];
    assert(current, 404, 'Customer not found.');
    const contact = mergeCustomerContact(v, current);
    const result = await db.query(
      'UPDATE customers SET name=$1,phone=$2,email=$3,address=COALESCE($5,address),notes=COALESCE($6,notes),alternate_phone=$7 WHERE id=$4 RETURNING id',
      [
        v.name,
        v.phone,
        contact.email,
        itemId,
        v.address ?? null,
        v.notes ?? null,
        contact.alternatePhone,
      ]
    );
    assert(result.rowCount, 404, 'Customer not found.');
    await audit(db, req.user.id, 'customer.updated', 'customer', itemId);
    return (await getCustomers(db)).find((c) => c.id === itemId);
  });
  res.json(result);
});
catalogRouter.post('/inventory', manage, async (req, res) => {
  const v = parse(schemas.inventory, req.body);
  const result = await transaction(async (db) => {
    const { rows } = await db.query(
      'INSERT INTO inventory(name,unit,quantity,low_stock_threshold,cost_cents) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [v.name, v.unit, v.quantity, v.lowStockThreshold, v.costCents]
    );
    const itemId = rows[0].id;
    await db.query(
      'INSERT INTO inventory_movements(inventory_id,quantity,reason,actor_id) VALUES($1,$2,$3,$4)',
      [itemId, v.quantity, 'Opening stock', req.user.id]
    );
    await audit(db, req.user.id, 'inventory.created', 'inventory', itemId);
    return (await getInventory(db)).find((i) => i.id === itemId);
  });
  res.status(201).json(result);
});
catalogRouter.put('/inventory/:id', manage, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.inventoryUpdate, req.body);
  const result = await transaction(async (db) => {
    const existing = await db.query(
      'SELECT unit FROM inventory WHERE id=$1 FOR UPDATE',
      [itemId]
    );
    assert(existing.rowCount, 404, 'Ingredient not found.');
    if (existing.rows[0].unit !== v.unit) {
      const used = await db.query(
        'SELECT inventory_id FROM recipes WHERE inventory_id=$1 UNION SELECT inventory_id FROM order_stock WHERE inventory_id=$1 UNION SELECT inventory_id FROM menu_option_recipes WHERE inventory_id=$1 UNION SELECT inventory_id FROM inventory_movements WHERE inventory_id=$1 AND quantity<>0 UNION SELECT inventory_id FROM purchase_order_items WHERE inventory_id=$1 LIMIT 1',
        [itemId]
      );
      assert(
        !used.rowCount,
        409,
        'The unit of an ingredient with recipe, order, stock movement or purchase history cannot change. Create a new ingredient.'
      );
    }
    await db.query(
      'UPDATE inventory SET name=$1,unit=$2,low_stock_threshold=$3,cost_cents=$4 WHERE id=$5',
      [v.name, v.unit, v.lowStockThreshold, v.costCents, itemId]
    );
    await audit(db, req.user.id, 'inventory.updated', 'inventory', itemId);
    return (await getInventory(db)).find((i) => i.id === itemId);
  });
  res.json(result);
});
catalogRouter.post('/inventory/:id/adjust', manage, async (req, res) => {
  const itemId = parse(id, req.params.id),
    v = parse(schemas.adjustment, req.body);
  const result = await transaction(async (db) => {
    const existing = await db.query(
      'SELECT quantity FROM inventory WHERE id=$1 FOR UPDATE',
      [itemId]
    );
    assert(existing.rowCount, 404, 'Ingredient not found.');
    assert(
      quantityMilli(existing.rows[0].quantity) + quantityMilli(v.quantity) >= 0,
      409,
      'Adjustment would make stock negative.'
    );
    await db.query('UPDATE inventory SET quantity=quantity+$1 WHERE id=$2', [
      v.quantity,
      itemId,
    ]);
    await db.query(
      'INSERT INTO inventory_movements(inventory_id,quantity,reason,actor_id) VALUES($1,$2,$3,$4)',
      [itemId, v.quantity, v.reason, req.user.id]
    );
    await audit(db, req.user.id, 'inventory.adjusted', 'inventory', itemId);
    return (await getInventory(db)).find((i) => i.id === itemId);
  });
  res.json(result);
});
catalogRouter.get('/inventory/movements', manage, async (req, res) => {
  const result = await pool.query(
    'SELECT m.id,m.inventory_id AS "inventoryId",i.name AS "itemName",m.quantity,m.reason,m.created_at AS "createdAt" FROM inventory_movements m JOIN inventory i ON i.id=m.inventory_id ORDER BY m.created_at DESC LIMIT 1000'
  );
  res.json(result.rows.map((r) => ({ ...r, quantity: Number(r.quantity) })));
});
catalogRouter.put('/settings', roles('admin'), async (req, res) => {
  const v = parse(schemas.settings, req.body);
  const result = await transaction(async (db) => {
    await db.query(
      'UPDATE settings SET restaurant_name=$1,address=$2,phone=$3,gst_number=$4,currency=$5,tax_rate_bps=$6,round_off_enabled=COALESCE($7,round_off_enabled)',
      [
        v.restaurantName,
        v.address,
        v.phone,
        v.gstNumber,
        v.currency,
        v.taxRateBps,
        v.roundOffEnabled ?? null,
      ]
    );
    await audit(db, req.user.id, 'settings.updated', 'settings', 'restaurant');
    return getSettings(db);
  });
  res.json(result);
});

catalogRouter.get('/customers/:id/orders', serve, async (req, res) => {
  const customerId = parse(id, req.params.id);
  assert(
    (await pool.query('SELECT id FROM customers WHERE id=$1', [customerId]))
      .rowCount,
    404,
    'Customer not found.'
  );
  res.json(
    await getOrderHistory(pool, parse(schemas.history, req.query), customerId)
  );
});
