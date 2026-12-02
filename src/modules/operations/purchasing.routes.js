import { Router } from 'express';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { manage } from '../auth/auth.js';
import { assert, quantityMilli } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { operationsSchemas, uuid, reasonSchema } from './operations.schemas.js';
import {
  purchaseLineTotalCents,
  weightedInventoryCost,
  incrementalReturnValueCents,
} from './operations.domain.js';
import { hash } from './operations.helpers.js';
export const purchasingRouter = Router();
const supplierSelect = `SELECT id,name,contact_name AS "contactName",phone,email,address,notes,active,created_at AS "createdAt" FROM suppliers`;
purchasingRouter.get('/suppliers', manage, async (req, res) =>
  res.json((await pool.query(`${supplierSelect} ORDER BY name`)).rows)
);
purchasingRouter.post('/suppliers', manage, async (req, res) => {
  const value = operationsSchemas.supplier.parse(req.body);
  const result = await transaction(async (db) => {
    const { rows } = await db.query(
      'INSERT INTO suppliers(name,contact_name,phone,email,address,notes,active) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [
        value.name,
        value.contactName,
        value.phone,
        value.email,
        value.address,
        value.notes,
        value.active,
      ]
    );
    await audit(db, req.user.id, 'supplier.created', 'supplier', rows[0].id);
    return (await db.query(`${supplierSelect} WHERE id=$1`, [rows[0].id]))
      .rows[0];
  });
  res.status(201).json(result);
});
purchasingRouter.put('/suppliers/:id', manage, async (req, res) => {
  const supplierId = uuid.parse(req.params.id),
    value = operationsSchemas.supplier.parse(req.body);
  const result = await transaction(async (db) => {
    const { rowCount } = await db.query(
      'UPDATE suppliers SET name=$1,contact_name=$2,phone=$3,email=$4,address=$5,notes=$6,active=$7 WHERE id=$8',
      [
        value.name,
        value.contactName,
        value.phone,
        value.email,
        value.address,
        value.notes,
        value.active,
        supplierId,
      ]
    );
    assert(rowCount, 404, 'Supplier not found.');
    await audit(db, req.user.id, 'supplier.updated', 'supplier', supplierId);
    return (await db.query(`${supplierSelect} WHERE id=$1`, [supplierId]))
      .rows[0];
  });
  res.json(result);
});
purchasingRouter.delete('/suppliers/:id', manage, async (req, res) => {
  const supplierId = uuid.parse(req.params.id);
  await transaction(async (db) => {
    assert(
      (
        await db.query('UPDATE suppliers SET active=false WHERE id=$1', [
          supplierId,
        ])
      ).rowCount,
      404,
      'Supplier not found.'
    );
    await audit(db, req.user.id, 'supplier.archived', 'supplier', supplierId);
  });
  res.json({ ok: true });
});

const purchaseSelect = `SELECT p.id,p.number,p.supplier_id AS "supplierId",p.supplier_name AS "supplierName",p.status,p.total_cents AS "totalCents",p.notes,p.cancellation_reason AS "cancellationReason",p.created_at AS "createdAt",p.ordered_at AS "orderedAt",p.received_at AS "receivedAt",COALESCE((SELECT json_agg(json_build_object('id',i.id,'inventoryId',i.inventory_id,'name',i.name,'unit',i.unit,'quantity',i.quantity,'unitCostCents',i.unit_cost_cents,'totalCents',i.total_cents,'returnedQuantity',i.returned_quantity) ORDER BY i.name) FROM purchase_order_items i WHERE i.purchase_order_id=p.id),'[]'::json) AS items,COALESCE((SELECT json_agg(json_build_object('id',r.id,'reason',r.reason,'totalCents',r.total_cents,'createdAt',r.created_at,'items',(SELECT json_agg(json_build_object('purchaseOrderItemId',ri.purchase_order_item_id,'quantity',ri.quantity,'unitCostCents',ri.unit_cost_cents,'totalCents',ri.total_cents)) FROM purchase_return_items ri WHERE ri.return_id=r.id)) ORDER BY r.created_at DESC) FROM purchase_returns r WHERE r.purchase_order_id=p.id),'[]'::json) AS returns FROM purchase_orders p`;
const purchaseData = (row) => ({ ...row, number: Number(row.number) });
async function getPurchase(db, purchaseId) {
  const { rows } = await db.query(`${purchaseSelect} WHERE p.id=$1`, [
    purchaseId,
  ]);
  assert(rows[0], 404, 'Purchase order not found.');
  return purchaseData(rows[0]);
}
async function lockPurchase(db, purchaseId) {
  const { rows } = await db.query(
    'SELECT * FROM purchase_orders WHERE id=$1 FOR UPDATE',
    [purchaseId]
  );
  assert(rows[0], 404, 'Purchase order not found.');
  return rows[0];
}
async function preparePurchase(db, value) {
  assert(
    new Set(value.items.map((item) => item.inventoryId)).size ===
      value.items.length,
    400,
    'Each ingredient can appear only once in a purchase.'
  );
  const supplier = (
    await db.query(
      'SELECT id,name,active FROM suppliers WHERE id=$1 FOR SHARE',
      [value.supplierId]
    )
  ).rows[0];
  assert(supplier?.active, 409, 'Choose an active supplier.');
  const ids = value.items.map((item) => item.inventoryId).sort();
  const { rows } = await db.query(
    'SELECT id,name,unit FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',
    [ids]
  );
  assert(rows.length === ids.length, 404, 'An ingredient no longer exists.');
  const items = value.items.map((item) => ({
    ...item,
    ...rows.find((row) => row.id === item.inventoryId),
    totalCents: purchaseLineTotalCents(item.quantity, item.unitCostCents),
  }));
  const totalCents = items.reduce((sum, item) => sum + item.totalCents, 0);
  assert(totalCents <= 2147483647, 400, 'Purchase amount is too large.');
  return { supplier, items, totalCents };
}
async function savePurchaseItems(db, purchaseId, items) {
  for (const item of items)
    await db.query(
      'INSERT INTO purchase_order_items(purchase_order_id,inventory_id,name,unit,quantity,unit_cost_cents,total_cents) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        purchaseId,
        item.inventoryId,
        item.name,
        item.unit,
        item.quantity,
        item.unitCostCents,
        item.totalCents,
      ]
    );
}
purchasingRouter.get('/purchase-orders', manage, async (req, res) => {
  const status = req.query.status
    ? z
        .enum(['draft', 'ordered', 'received', 'cancelled'])
        .parse(req.query.status)
    : null;
  const { rows } = await pool.query(
    `${purchaseSelect} WHERE ($1::text IS NULL OR p.status=$1) ORDER BY p.created_at DESC LIMIT 200`,
    [status]
  );
  res.json(rows.map(purchaseData));
});
purchasingRouter.get('/purchase-orders/:id', manage, async (req, res) =>
  res.json(await getPurchase(pool, uuid.parse(req.params.id)))
);
purchasingRouter.post('/purchase-orders', manage, async (req, res) => {
  const value = operationsSchemas.purchase.parse(req.body);
  const result = await transaction(async (db) => {
    const prepared = await preparePurchase(db, value);
    const { rows } = await db.query(
      'INSERT INTO purchase_orders(supplier_id,supplier_name,total_cents,notes,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [
        value.supplierId,
        prepared.supplier.name,
        prepared.totalCents,
        value.notes,
        req.user.id,
      ]
    );
    await savePurchaseItems(db, rows[0].id, prepared.items);
    await audit(
      db,
      req.user.id,
      'purchase.created',
      'purchase_order',
      rows[0].id
    );
    return getPurchase(db, rows[0].id);
  });
  res.status(201).json(result);
});
purchasingRouter.put('/purchase-orders/:id', manage, async (req, res) => {
  const purchaseId = uuid.parse(req.params.id),
    value = operationsSchemas.purchase.parse(req.body);
  const result = await transaction(async (db) => {
    const previous = await lockPurchase(db, purchaseId);
    assert(
      previous.status === 'draft',
      409,
      'Only draft purchase orders can be edited.'
    );
    const prepared = await preparePurchase(db, value);
    await db.query(
      'UPDATE purchase_orders SET supplier_id=$1,supplier_name=$2,total_cents=$3,notes=$4,updated_at=now() WHERE id=$5',
      [
        value.supplierId,
        prepared.supplier.name,
        prepared.totalCents,
        value.notes,
        purchaseId,
      ]
    );
    await db.query(
      'DELETE FROM purchase_order_items WHERE purchase_order_id=$1',
      [purchaseId]
    );
    await savePurchaseItems(db, purchaseId, prepared.items);
    await audit(
      db,
      req.user.id,
      'purchase.updated',
      'purchase_order',
      purchaseId
    );
    return getPurchase(db, purchaseId);
  });
  res.json(result);
});
purchasingRouter.post(
  '/purchase-orders/:id/order',
  manage,
  async (req, res) => {
    const purchaseId = uuid.parse(req.params.id);
    const result = await transaction(async (db) => {
      const previous = await lockPurchase(db, purchaseId);
      assert(
        previous.status === 'draft',
        409,
        'Only a draft can be marked as ordered.'
      );
      const supplier = (
        await db.query('SELECT active FROM suppliers WHERE id=$1 FOR SHARE', [
          previous.supplier_id,
        ])
      ).rows[0];
      assert(supplier?.active, 409, 'This supplier is inactive.');
      await db.query(
        "UPDATE purchase_orders SET status='ordered',ordered_at=now(),updated_at=now() WHERE id=$1",
        [purchaseId]
      );
      await audit(
        db,
        req.user.id,
        'purchase.ordered',
        'purchase_order',
        purchaseId
      );
      return getPurchase(db, purchaseId);
    });
    res.json(result);
  }
);
purchasingRouter.post(
  '/purchase-orders/:id/receive',
  manage,
  async (req, res) => {
    const purchaseId = uuid.parse(req.params.id);
    const result = await transaction(async (db) => {
      const previous = await lockPurchase(db, purchaseId);
      assert(
        previous.status === 'ordered',
        409,
        'Only an ordered purchase can be received once.'
      );
      const items = (
        await db.query(
          'SELECT * FROM purchase_order_items WHERE purchase_order_id=$1 ORDER BY inventory_id',
          [purchaseId]
        )
      ).rows;
      const stocks = (
        await db.query(
          'SELECT id,quantity,cost_cents,unit FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [items.map((item) => item.inventory_id)]
        )
      ).rows;
      for (const item of items) {
        const stock = stocks.find((row) => row.id === item.inventory_id);
        assert(
          stock && stock.unit === item.unit,
          409,
          'An ingredient unit changed. Cancel this purchase and create a new one using the current unit before receiving.'
        );
        const newCost = weightedInventoryCost(
          stock.quantity,
          stock.cost_cents,
          item.quantity,
          item.unit_cost_cents
        );
        await db.query(
          'UPDATE inventory SET quantity=quantity+$1,cost_cents=$2 WHERE id=$3',
          [item.quantity, newCost, item.inventory_id]
        );
        await db.query(
          'INSERT INTO inventory_movements(inventory_id,quantity,reason,actor_id) VALUES($1,$2,$3,$4)',
          [
            item.inventory_id,
            item.quantity,
            `Purchase PO-${previous.number} received`,
            req.user.id,
          ]
        );
      }
      await db.query(
        "UPDATE purchase_orders SET status='received',received_at=now(),updated_at=now() WHERE id=$1",
        [purchaseId]
      );
      await audit(
        db,
        req.user.id,
        'purchase.received',
        'purchase_order',
        purchaseId
      );
      return getPurchase(db, purchaseId);
    });
    res.json(result);
  }
);
purchasingRouter.post(
  '/purchase-orders/:id/cancel',
  manage,
  async (req, res) => {
    const purchaseId = uuid.parse(req.params.id),
      value = reasonSchema.parse(req.body);
    const result = await transaction(async (db) => {
      const previous = await lockPurchase(db, purchaseId);
      assert(
        ['draft', 'ordered'].includes(previous.status),
        409,
        'A received or cancelled purchase cannot be cancelled. Use a return for received goods.'
      );
      await db.query(
        "UPDATE purchase_orders SET status='cancelled',cancellation_reason=$1,updated_at=now() WHERE id=$2",
        [value.reason, purchaseId]
      );
      await audit(
        db,
        req.user.id,
        'purchase.cancelled',
        'purchase_order',
        purchaseId
      );
      return getPurchase(db, purchaseId);
    });
    res.json(result);
  }
);
purchasingRouter.post(
  '/purchase-orders/:id/returns',
  manage,
  async (req, res) => {
    const purchaseId = uuid.parse(req.params.id),
      value = operationsSchemas.purchaseReturn.parse(req.body),
      requestHash = hash(value);
    assert(
      new Set(value.items.map((item) => item.purchaseOrderItemId)).size ===
        value.items.length,
      400,
      'Each purchase line can appear only once in a return.'
    );
    let replay = false;
    const result = await transaction(async (db) => {
      const purchase = await lockPurchase(db, purchaseId);
      assert(
        purchase.status === 'received',
        409,
        'Only received purchases can be returned.'
      );
      const existing = (
        await db.query(
          'SELECT request_hash FROM purchase_returns WHERE purchase_order_id=$1 AND idempotency_key=$2',
          [purchaseId, value.idempotencyKey]
        )
      ).rows[0];
      if (existing) {
        assert(
          existing.request_hash === requestHash,
          409,
          'This return key was already used with different details.'
        );
        replay = true;
        return getPurchase(db, purchaseId);
      }
      const lines = (
        await db.query(
          'SELECT * FROM purchase_order_items WHERE purchase_order_id=$1 ORDER BY inventory_id',
          [purchaseId]
        )
      ).rows;
      const items = value.items.map((item) => {
        const line = lines.find((row) => row.id === item.purchaseOrderItemId);
        assert(line, 404, 'Return line not found in this purchase.');
        assert(
          quantityMilli(line.returned_quantity) +
            quantityMilli(item.quantity) <=
            quantityMilli(line.quantity),
          409,
          'Return quantity exceeds the unreturned received quantity.'
        );
        return {
          ...item,
          line,
          totalCents: incrementalReturnValueCents(
            line.returned_quantity,
            item.quantity,
            line.unit_cost_cents
          ),
        };
      });
      const stocks = (
        await db.query(
          'SELECT id,quantity FROM inventory WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [items.map((item) => item.line.inventory_id).sort()]
        )
      ).rows;
      for (const item of items)
        assert(
          quantityMilli(
            stocks.find((stock) => stock.id === item.line.inventory_id).quantity
          ) >= quantityMilli(item.quantity),
          409,
          'There is insufficient on-hand stock for this return.'
        );
      const total = items.reduce((sum, item) => sum + item.totalCents, 0);
      assert(total <= 2147483647, 400, 'Return total is too large.');
      const { rows } = await db.query(
        'INSERT INTO purchase_returns(purchase_order_id,reason,total_cents,idempotency_key,request_hash,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [
          purchaseId,
          value.reason,
          total,
          value.idempotencyKey,
          requestHash,
          req.user.id,
        ]
      );
      for (const item of items) {
        await db.query(
          'INSERT INTO purchase_return_items(return_id,purchase_order_item_id,quantity,unit_cost_cents,total_cents) VALUES($1,$2,$3,$4,$5)',
          [
            rows[0].id,
            item.line.id,
            item.quantity,
            item.line.unit_cost_cents,
            item.totalCents,
          ]
        );
        await db.query(
          'UPDATE purchase_order_items SET returned_quantity=returned_quantity+$1 WHERE id=$2',
          [item.quantity, item.line.id]
        );
        await db.query(
          'UPDATE inventory SET quantity=quantity-$1 WHERE id=$2',
          [item.quantity, item.line.inventory_id]
        );
        await db.query(
          'INSERT INTO inventory_movements(inventory_id,quantity,reason,actor_id) VALUES($1,$2,$3,$4)',
          [
            item.line.inventory_id,
            -item.quantity,
            `Return PO-${purchase.number}: ${value.reason}`,
            req.user.id,
          ]
        );
      }
      await audit(
        db,
        req.user.id,
        'purchase.returned',
        'purchase_order',
        purchaseId
      );
      return getPurchase(db, purchaseId);
    });
    res.status(replay ? 200 : 201).json(result);
  }
);
