import { hasPermission } from '../access/permissions.js';
import { Router } from 'express';
import { pool, transaction } from '../../db/pool.js';
import { serve } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { schemas, parse, id } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';
import { getOrder } from './orders.repository.js';
import {
  createOrder,
  activeAssignment,
  customerSnapshot,
  requestHash,
} from './order.service.js';
export const draftsRouter = Router();
draftsRouter.use(serve);
const draftSelect = `SELECT d.id,d.label,d.type,d.table_id AS "tableId",d.customer_id AS "customerId",d.assigned_to AS "assignedTo",d.coupon_code AS "couponCode",d.notes,d.discount_cents AS "discountCents",d.discount_type AS "discountType",d.discount_percent_bps AS "discountPercentBps",d.items,d.revision,d.status,d.sent_order_id AS "sentOrderId",d.created_by AS "createdById",u.name AS "createdByName",d.created_at AS "createdAt",d.updated_at AS "updatedAt" FROM order_drafts d JOIN users u ON u.id=d.created_by`;
async function getDraft(db, draftId) {
  const draft = (await db.query(`${draftSelect} WHERE d.id=$1`, [draftId]))
    .rows[0];
  assert(draft, 404, 'Held order not found.');
  return draft;
}
async function lockedDraft(db, draftId) {
  const draft = (
    await db.query('SELECT * FROM order_drafts WHERE id=$1 FOR UPDATE', [
      draftId,
    ])
  ).rows[0];
  assert(draft, 404, 'Held order not found.');
  return draft;
}
async function validateDraft(db, v, user) {
  assert(
    hasPermission(user, 'orders.discount') ||
      (v.discountCents === 0 && !v.discountPercentBps),
    403,
    'A cashier or manager must authorize manual discounts.'
  );
  assert(
    !v.couponCode || (v.discountCents === 0 && v.discountType !== 'percent'),
    400,
    'A coupon cannot be combined with a manual discount.'
  );
  assert(
    v.type === 'dine_in' || !v.tableId,
    400,
    'Only dine-in drafts can have a table.'
  );
  let assignedTo = v.assignedTo;
  if (v.tableId) {
    const table = (
      await db.query(
        'SELECT id,assigned_to FROM dining_tables WHERE id=$1 FOR SHARE',
        [v.tableId]
      )
    ).rows[0];
    assert(table, 404, 'Table not found.');
    if (assignedTo === undefined && table.assigned_to) {
      const user = (
        await db.query('SELECT active FROM users WHERE id=$1', [
          table.assigned_to,
        ])
      ).rows[0];
      if (user?.active) assignedTo = table.assigned_to;
    }
  }
  await customerSnapshot(db, v.customerId);
  await activeAssignment(db, assignedTo);
  const itemIds = [...new Set(v.items.map((i) => i.menuItemId))];
  if (itemIds.length) {
    const menu = (
      await db.query(
        'SELECT id,name FROM menu_items WHERE id=ANY($1::uuid[]) AND NOT archived ORDER BY id FOR SHARE',
        [itemIds]
      )
    ).rows;
    assert(
      menu.length === itemIds.length,
      400,
      'A selected menu item no longer exists. Remove it before saving.'
    );
    const options = (
      await db.query(
        'SELECT id,menu_item_id,kind FROM menu_item_options WHERE menu_item_id=ANY($1::uuid[])',
        [itemIds]
      )
    ).rows;
    for (const item of v.items) {
      assert(
        item.variantId ||
          !options.some(
            (o) => o.menu_item_id === item.menuItemId && o.kind === 'variant'
          ),
        400,
        `Choose a size for ${menu.find((row) => row.id === item.menuItemId).name}.`
      );
      if (item.variantId)
        assert(
          options.some(
            (o) =>
              o.id === item.variantId &&
              o.menu_item_id === item.menuItemId &&
              o.kind === 'variant'
          ),
          400,
          'A draft variant is no longer available on this menu item.'
        );
      for (const optionId of item.addOnIds || [])
        assert(
          options.some(
            (o) =>
              o.id === optionId &&
              o.menu_item_id === item.menuItemId &&
              o.kind === 'add_on'
          ),
          400,
          'A draft add-on is no longer available on this menu item.'
        );
    }
  }
  return assignedTo || null;
}
draftsRouter.get('/', async (req, res) =>
  res.json(
    (
      await pool.query(
        `${draftSelect} WHERE d.status='held' ORDER BY d.updated_at DESC`
      )
    ).rows
  )
);
draftsRouter.get('/:id', async (req, res) =>
  res.json(await getDraft(pool, parse(id, req.params.id)))
);
draftsRouter.post('/', async (req, res) => {
  const v = parse(schemas.draft, req.body),
    hash = requestHash(v);
  let replay = false;
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `draft:${req.user.id}:${v.idempotencyKey}`,
    ]);
    const previous = (
      await db.query(
        'SELECT id,request_hash FROM order_drafts WHERE created_by=$1 AND idempotency_key=$2',
        [req.user.id, v.idempotencyKey]
      )
    ).rows[0];
    if (previous) {
      assert(
        previous.request_hash === hash,
        409,
        'This request key was used for different held order details.'
      );
      replay = true;
      return getDraft(db, previous.id);
    }
    const assignedTo = await validateDraft(db, v, req.user);
    const result = await db.query(
      'INSERT INTO order_drafts(label,type,table_id,customer_id,assigned_to,notes,discount_cents,coupon_code,items,created_by,idempotency_key,request_hash,discount_type,discount_percent_bps) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id',
      [
        v.label,
        v.type,
        v.tableId || null,
        v.customerId || null,
        assignedTo,
        v.notes,
        v.discountCents,
        v.couponCode || null,
        JSON.stringify(v.items),
        req.user.id,
        v.idempotencyKey,
        hash,
        v.discountType,
        v.discountPercentBps,
      ]
    );
    await audit(db, req.user.id, 'draft.created', 'draft', result.rows[0].id);
    return getDraft(db, result.rows[0].id);
  });
  res.status(replay ? 200 : 201).json(result);
});
draftsRouter.put('/:id', async (req, res) => {
  const draftId = parse(id, req.params.id),
    v = parse(schemas.draftUpdate, req.body);
  const result = await transaction(async (db) => {
    const draft = await lockedDraft(db, draftId);
    assert(draft.status === 'held', 409, 'This held order was already sent.');
    assert(
      draft.revision === v.revision,
      409,
      'This held order changed on another screen. Reload it before saving.'
    );
    const assignedTo = await validateDraft(db, v, req.user);
    await db.query(
      'UPDATE order_drafts SET label=$1,type=$2,table_id=$3,customer_id=$4,assigned_to=$5,notes=$6,discount_cents=$7,coupon_code=$8,items=$9,discount_type=$11,discount_percent_bps=$12,revision=revision+1,updated_at=now() WHERE id=$10',
      [
        v.label,
        v.type,
        v.tableId || null,
        v.customerId || null,
        assignedTo,
        v.notes,
        v.discountCents,
        v.couponCode || null,
        JSON.stringify(v.items),
        draftId,
        v.discountType,
        v.discountPercentBps,
      ]
    );
    await audit(db, req.user.id, 'draft.updated', 'draft', draftId);
    return getDraft(db, draftId);
  });
  res.json(result);
});
draftsRouter.delete('/:id', async (req, res) => {
  const draftId = parse(id, req.params.id),
    v = parse(schemas.revision, req.body);
  await transaction(async (db) => {
    const draft = await lockedDraft(db, draftId);
    assert(draft.status === 'held', 409, 'A sent draft cannot be deleted.');
    assert(
      draft.revision === v.revision,
      409,
      'This held order changed on another screen. Reload it before deleting.'
    );
    await db.query('DELETE FROM order_drafts WHERE id=$1', [draftId]);
    await audit(db, req.user.id, 'draft.deleted', 'draft', draftId);
  });
  res.json({ ok: true });
});
draftsRouter.post('/:id/send', async (req, res) => {
  const draftId = parse(id, req.params.id),
    v = parse(schemas.revision, req.body);
  const order = await transaction(async (db) => {
    const draft = await lockedDraft(db, draftId);
    if (draft.status === 'sent') return getOrder(draft.sent_order_id, db);
    assert(
      draft.revision === v.revision,
      409,
      'This held order changed on another screen. Reload it before sending.'
    );
    const payload = parse(schemas.order, {
      type: draft.type,
      tableId: draft.table_id,
      customerId: draft.customer_id,
      assignedTo: draft.assigned_to,
      notes: draft.notes,
      discountCents: draft.discount_cents,
      discountType: draft.discount_type,
      discountPercentBps: draft.discount_percent_bps,
      items: draft.items,
      idempotencyKey: draft.id,
      ...(draft.coupon_code ? { couponCode: draft.coupon_code } : {}),
    });
    const { order } = await createOrder(db, payload, req.user, { draftId });
    await db.query(
      "UPDATE order_drafts SET status='sent',sent_order_id=$1,revision=revision+1,updated_at=now() WHERE id=$2",
      [order.id, draftId]
    );
    await audit(db, req.user.id, 'draft.sent', 'draft', draftId);
    return order;
  });
  res.json(order);
});
