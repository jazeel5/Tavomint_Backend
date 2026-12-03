import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { roles, manage, operate, serve } from '../auth/auth.js';
import { assert, calculateTotals } from '../../shared/domain.js';
import { id, parse } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';
import { getOrder, lockOrder } from '../orders/orders.repository.js';
import { recordOrderAction } from '../orders/order.service.js';

export const addonsRouter = Router();
const floor = roles('admin', 'manager', 'cashier', 'waiter');
const allStaff = roles('admin', 'manager', 'cashier', 'waiter', 'kitchen');
const points = z.number().int().positive().max(21474836);
export const addonSchemas = {
  redeem: z.object({ points }).strict(),
  feedback: z
    .object({
      orderId: id.nullish(),
      customerId: id.nullish(),
      rating: z.number().int().min(1).max(5),
      notes: z.string().trim().max(2000).default(''),
      idempotencyKey: id,
    })
    .strict()
    .refine((v) => v.orderId || v.customerId, 'Select an order or a customer.'),
  review: z
    .object({
      status: z.enum(['new', 'reviewed', 'resolved']),
      responseNotes: z.string().trim().max(2000).default(''),
    })
    .strict(),
};

// Keep available points and refund reversal debt independently non-negative.
export function loyaltyCredit(balance, debt, amount) {
  const debtCleared = Math.min(debt, amount);
  const next = {
    balance: balance + amount - debtCleared,
    debt: debt - debtCleared,
  };
  assert(
    Number.isSafeInteger(next.balance) && next.balance <= 2147483647,
    409,
    'Loyalty balance limit exceeded.'
  );
  return next;
}
export function loyaltyReverseEarn(balance, debt, amount) {
  const deducted = Math.min(balance, amount);
  const next = { balance: balance - deducted, debt: debt + amount - deducted };
  assert(
    Number.isSafeInteger(next.debt) && next.debt <= 2147483647,
    409,
    'Loyalty reversal limit exceeded.'
  );
  return next;
}
export const loyaltyEarnedPoints = (totalCents) =>
  Math.floor(totalCents / 10000);

const accountSelect = `SELECT c.id AS "customerId",c.name AS "customerName",c.phone,c.alternate_phone AS "alternatePhone",
 COALESCE(a.balance_points,0)::integer AS "balancePoints",
 COALESCE(a.reversal_debt_points,0)::integer AS "reversalDebtPoints"
 FROM customers c LEFT JOIN loyalty_accounts a ON a.customer_id=c.id`;
async function accountView(db, customerId) {
  const result = await db.query(`${accountSelect} WHERE c.id=$1`, [customerId]);
  assert(result.rows[0], 404, 'Customer not found.');
  return result.rows[0];
}
async function lockAccount(db, customerId) {
  await db.query(
    'INSERT INTO loyalty_accounts(customer_id) VALUES($1) ON CONFLICT(customer_id) DO NOTHING',
    [customerId]
  );
  return (
    await db.query(
      'SELECT * FROM loyalty_accounts WHERE customer_id=$1 FOR UPDATE',
      [customerId]
    )
  ).rows[0];
}
async function saveLedger(
  db,
  customerId,
  orderId,
  event,
  amount,
  next,
  actorId
) {
  await db.query(
    'UPDATE loyalty_accounts SET balance_points=$1,reversal_debt_points=$2,updated_at=now() WHERE customer_id=$3',
    [next.balance, next.debt, customerId]
  );
  await db.query(
    'INSERT INTO loyalty_ledger(customer_id,order_id,event,points,balance_after,reversal_debt_after,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [customerId, orderId, event, amount, next.balance, next.debt, actorId]
  );
}

// Caller holds the order lock and owns the settlement transaction.
export async function awardLoyalty(db, orderId, actorId) {
  const order = (await db.query('SELECT * FROM orders WHERE id=$1', [orderId]))
    .rows[0];
  if (!order?.customer_id || order.payment_status !== 'paid') return;
  const account = await lockAccount(db, order.customer_id);
  if (
    (
      await db.query(
        "SELECT id FROM loyalty_ledger WHERE order_id=$1 AND event='earn'",
        [orderId]
      )
    ).rowCount
  )
    return;
  const amount = loyaltyEarnedPoints(order.total_cents);
  const next = loyaltyCredit(
    account.balance_points,
    account.reversal_debt_points,
    amount
  );
  await saveLedger(
    db,
    order.customer_id,
    orderId,
    'earn',
    amount,
    next,
    actorId
  );
  await audit(db, actorId, 'loyalty.earned', 'order', orderId);
}

// Restore the spent points first, then reverse rewards earned on a refunded bill.
export async function reverseLoyalty(db, orderId, actorId) {
  const entries = (
    await db.query(
      'SELECT * FROM loyalty_ledger WHERE order_id=$1 ORDER BY created_at,id',
      [orderId]
    )
  ).rows;
  if (!entries.length) return;
  const customerId = entries[0].customer_id;
  const account = await lockAccount(db, customerId);
  // Re-read after locking the account: repeated hooks cannot duplicate reversals.
  const latest = (
    await db.query('SELECT * FROM loyalty_ledger WHERE order_id=$1', [orderId])
  ).rows;
  let next = {
    balance: account.balance_points,
    debt: account.reversal_debt_points,
  };
  const redeem = latest.find((e) => e.event === 'redeem');
  if (redeem && !latest.some((e) => e.event === 'redeem_reversed')) {
    next = loyaltyCredit(next.balance, next.debt, redeem.points);
    await saveLedger(
      db,
      customerId,
      orderId,
      'redeem_reversed',
      redeem.points,
      next,
      actorId
    );
  }
  const earn = latest.find((e) => e.event === 'earn');
  if (earn && !latest.some((e) => e.event === 'earn_reversed')) {
    next = loyaltyReverseEarn(next.balance, next.debt, earn.points);
    await saveLedger(
      db,
      customerId,
      orderId,
      'earn_reversed',
      earn.points,
      next,
      actorId
    );
  }
}

addonsRouter.get('/loyalty/accounts', floor, async (_req, res) => {
  res.json(
    (await pool.query(`${accountSelect} ORDER BY c.name,c.id LIMIT 1000`)).rows
  );
});
addonsRouter.get('/loyalty/customers/:id', floor, async (req, res) => {
  const customerId = parse(id, req.params.id);
  const account = await accountView(pool, customerId);
  const ledger = (
    await pool.query(
      `SELECT l.id,l.order_id AS "orderId",o.number AS "orderNumber",l.event,l.points,l.balance_after AS "balanceAfter",l.reversal_debt_after AS "reversalDebtAfter",l.created_at AS "createdAt",u.name AS "actorName" FROM loyalty_ledger l JOIN orders o ON o.id=l.order_id LEFT JOIN users u ON u.id=l.actor_id WHERE l.customer_id=$1 ORDER BY l.created_at DESC,l.id DESC LIMIT 200`,
      [customerId]
    )
  ).rows.map((row) => ({ ...row, orderNumber: Number(row.orderNumber) }));
  res.json({ account, ledger });
});
addonsRouter.post('/orders/:id/loyalty', operate, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(addonSchemas.redeem, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assert(
      order.customer_id,
      409,
      'Link a saved customer to this order before redeeming points.'
    );
    assert(
      order.payment_status === 'unpaid' &&
        ['open', 'preparing', 'ready'].includes(order.status),
      409,
      'Points can only be redeemed against an active unpaid order.'
    );
    const account = await lockAccount(db, order.customer_id);
    const previous = (
      await db.query(
        "SELECT points FROM loyalty_ledger WHERE order_id=$1 AND event='redeem'",
        [orderId]
      )
    ).rows[0];
    if (previous) {
      assert(
        previous.points === v.points,
        409,
        'This order already has a different loyalty redemption.'
      );
      return {
        order: await getOrder(orderId, db),
        account: await accountView(db, order.customer_id),
      };
    }
    assert(
      !order.coupon_code && order.discount_cents === 0,
      409,
      'Loyalty points cannot be combined with coupons or another discount.'
    );
    assert(
      account.reversal_debt_points === 0,
      409,
      'Earn more points to clear the refunded reward adjustment before redeeming.'
    );
    assert(
      account.balance_points >= v.points,
      409,
      'The customer does not have enough loyalty points.'
    );
    const discount = v.points * 100;
    assert(
      discount <= order.subtotal_cents,
      400,
      'The loyalty discount cannot exceed the order subtotal.'
    );
    const totals = calculateTotals(
      [{ quantity: 1, unitPriceCents: order.subtotal_cents }],
      discount,
      order.tax_rate_bps
    );
    await db.query(
      'UPDATE orders SET discount_cents=$1,tax_cents=$2,total_cents=$3,loyalty_points_redeemed=$4,loyalty_discount_cents=$1,tax_adjustment_cents=0,updated_at=now() WHERE id=$5',
      [discount, totals.taxCents, totals.totalCents, v.points, orderId]
    );
    await saveLedger(
      db,
      order.customer_id,
      orderId,
      'redeem',
      v.points,
      { balance: account.balance_points - v.points, debt: 0 },
      req.user.id
    );
    await recordOrderAction(db, req.user, orderId, 'loyalty.redeemed', {
      points: v.points,
      discountCents: discount,
    });
    return {
      order: await getOrder(orderId, db),
      account: await accountView(db, order.customer_id),
    };
  });
  res.json(result);
});

const feedbackSelect = `SELECT f.id,f.order_id AS "orderId",o.number AS "orderNumber",f.customer_id AS "customerId",f.customer_name AS "customerName",f.rating,f.notes,f.status,f.response_notes AS "responseNotes",u.name AS "createdByName",f.created_at AS "createdAt",f.updated_at AS "updatedAt" FROM customer_feedback f LEFT JOIN orders o ON o.id=f.order_id JOIN users u ON u.id=f.created_by`;
const feedbackView = (row) => ({
  ...row,
  orderNumber: row.orderNumber === null ? null : Number(row.orderNumber),
});
async function getFeedback(db, feedbackId) {
  const row = (await db.query(`${feedbackSelect} WHERE f.id=$1`, [feedbackId]))
    .rows[0];
  assert(row, 404, 'Feedback record not found.');
  return feedbackView(row);
}
addonsRouter.get('/feedback', floor, async (_req, res) => {
  const items = (
    await pool.query(
      `${feedbackSelect} ORDER BY f.created_at DESC,f.id DESC LIMIT 500`
    )
  ).rows.map(feedbackView);
  const summary = (
    await pool.query(
      `SELECT count(*)::integer AS count,COALESCE(round(avg(rating),2),0)::float8 AS "averageRating",count(*) FILTER(WHERE status='new')::integer AS "openCount" FROM customer_feedback`
    )
  ).rows[0];
  res.json({ items, summary });
});
addonsRouter.post('/feedback', floor, async (req, res) => {
  const v = parse(addonSchemas.feedback, req.body);
  const hash = createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `feedback:${req.user.id}:${v.idempotencyKey}`,
    ]);
    const previous = (
      await db.query(
        'SELECT id,request_hash FROM customer_feedback WHERE created_by=$1 AND idempotency_key=$2',
        [req.user.id, v.idempotencyKey]
      )
    ).rows[0];
    if (previous) {
      assert(
        previous.request_hash === hash,
        409,
        'This request key was already used for different feedback.'
      );
      return { feedback: await getFeedback(db, previous.id), replay: true };
    }
    let customerId = v.customerId || null,
      customerName = '';
    if (v.orderId) {
      const order = await lockOrder(db, v.orderId);
      assert(
        order.status !== 'merged',
        409,
        'Record feedback against the destination bill after a merge.'
      );
      assert(
        !v.customerId || order.customer_id === v.customerId,
        400,
        'The selected customer does not match this order.'
      );
      customerId = order.customer_id;
      customerName = order.customer_name || '';
      assert(
        !(
          await db.query('SELECT id FROM customer_feedback WHERE order_id=$1', [
            order.id,
          ])
        ).rowCount,
        409,
        'This order already has feedback.'
      );
    }
    if (customerId) {
      const customer = (
        await db.query('SELECT name FROM customers WHERE id=$1 FOR SHARE', [
          customerId,
        ])
      ).rows[0];
      assert(customer, 404, 'Customer not found.');
      customerName ||= customer.name;
    }
    const feedbackId = (
      await db.query(
        'INSERT INTO customer_feedback(order_id,customer_id,customer_name,rating,notes,created_by,idempotency_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [
          v.orderId || null,
          customerId,
          customerName,
          v.rating,
          v.notes,
          req.user.id,
          v.idempotencyKey,
          hash,
        ]
      )
    ).rows[0].id;
    await audit(db, req.user.id, 'feedback.recorded', 'feedback', feedbackId);
    return { feedback: await getFeedback(db, feedbackId), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.feedback);
});
addonsRouter.patch('/feedback/:id', manage, async (req, res) => {
  const feedbackId = parse(id, req.params.id),
    v = parse(addonSchemas.review, req.body);
  res.json(
    await transaction(async (db) => {
      const result = await db.query(
        'UPDATE customer_feedback SET status=$1,response_notes=$2,updated_at=now() WHERE id=$3 RETURNING id',
        [v.status, v.responseNotes, feedbackId]
      );
      assert(result.rowCount, 404, 'Feedback record not found.');
      await audit(
        db,
        req.user.id,
        `feedback.${v.status}`,
        'feedback',
        feedbackId
      );
      return getFeedback(db, feedbackId);
    })
  );
});

// Follow each line's current bill owner after split/merge. KOTs retain their origin.
const readyCondition = `EXISTS(SELECT 1 FROM order_items oi JOIN kot_items ki ON ki.order_item_id=oi.id JOIN kot_tickets k ON k.id=ki.ticket_id WHERE oi.order_id=o.id AND oi.voided_at IS NULL AND k.status='ready')
 AND NOT EXISTS(SELECT 1 FROM order_items oi JOIN kot_items ki ON ki.order_item_id=oi.id JOIN kot_tickets k ON k.id=ki.ticket_id WHERE oi.order_id=o.id AND oi.voided_at IS NULL AND k.status NOT IN ('ready','cancelled'))`;
addonsRouter.get('/pickup-tokens', allStaff, async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id AS "orderId",o.number,o.payment_status AS "paymentStatus",EXISTS(SELECT 1 FROM customer_credit_orders credit WHERE credit.order_id=o.id AND credit.status='open') AS "onAccount",(SELECT max(k.updated_at) FROM order_items oi JOIN kot_items ki ON ki.order_item_id=oi.id JOIN kot_tickets k ON k.id=ki.ticket_id WHERE oi.order_id=o.id AND oi.voided_at IS NULL AND k.status='ready') AS "readyAt",(SELECT sum(quantity)::integer FROM order_items WHERE order_id=o.id AND voided_at IS NULL) AS "itemCount" FROM orders o WHERE o.type='takeaway' AND o.status IN ('open','preparing','ready','completed') AND o.payment_status IN ('unpaid','paid') AND o.pickup_collected_at IS NULL AND ${readyCondition} ORDER BY "readyAt",o.number LIMIT 200`
  );
  res.json(rows.map((row) => ({ ...row, number: Number(row.number) })));
});
addonsRouter.post('/pickup-tokens/:id/collect', serve, async (req, res) => {
  const orderId = parse(id, req.params.id);
  parse(z.object({}).strict(), req.body);
  await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    const approvedCredit =
      order.payment_status === 'unpaid' &&
      Boolean(
        (
          await db.query(
            "SELECT id FROM customer_credit_orders WHERE order_id=$1 AND status='open'",
            [orderId]
          )
        ).rowCount
      );
    assert(
      order.type === 'takeaway' &&
        (order.payment_status === 'paid' || approvedCredit) &&
        order.status === 'completed',
      409,
      'Only a paid or approved account takeaway order can be collected.'
    );
    if (order.pickup_collected_at) return;
    assert(
      (
        await db.query(
          `SELECT o.id FROM orders o WHERE o.id=$1 AND ${readyCondition}`,
          [orderId]
        )
      ).rowCount,
      409,
      'All kitchen tickets must be ready before collection.'
    );
    await db.query(
      'UPDATE orders SET pickup_collected_at=now(),updated_at=now() WHERE id=$1',
      [orderId]
    );
    await recordOrderAction(db, req.user, orderId, 'pickup.collected');
  });
  res.json({ ok: true });
});
