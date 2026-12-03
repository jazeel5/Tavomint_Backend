import { Router } from 'express';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { operate, manage } from '../auth/auth.js';
import { id, parse } from '../../shared/validation.js';
import { assert } from '../../shared/domain.js';
import {
  getOrder,
  lockOrder,
  assertActive,
} from '../orders/orders.repository.js';
import { recordOrderAction, requestHash } from '../orders/order.service.js';
import { cancelUnpaidOrder } from '../orders/cancellation.service.js';
import {
  creditSelect,
  creditView,
  receiptSelect,
  receiptView,
  getReceipt,
  accountSummary,
} from './customer-accounts.repository.js';
export const customerAccountsRouter = Router();
const cents = z.number().int().min(1).max(2147483647);
const notes = z.string().trim().max(1000).default('');
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !v.startsWith('0000-') &&
      !Number.isNaN(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
    'Use a valid calendar date.'
  );
const pageNumber = (fallback, max) =>
  z
    .union([z.number(), z.string().regex(/^[1-9]\d*$/)])
    .pipe(z.coerce.number().int().min(1).max(max))
    .default(fallback);
export const customerAccountSchemas = {
  query: z
    .object({
      q: z.string().trim().max(120).default(''),
      page: pageNumber(1, 1000000),
      pageSize: pageNumber(25, 100),
    })
    .strict(),
  detail: z
    .object({ page: pageNumber(1, 1000000), pageSize: pageNumber(25, 100) })
    .strict(),
  post: z.object({ idempotencyKey: id, notes, dueOn: day.nullish() }).strict(),
  receipt: z
    .object({
      orderId: id,
      amountCents: cents,
      method: z.enum(['cash', 'card', 'upi', 'bank']),
      reference: z.string().trim().max(120).default(''),
      notes,
      idempotencyKey: id,
    })
    .strict(),
  void: z
    .object({ reason: z.string().trim().min(3).max(500), idempotencyKey: id })
    .strict(),
};
export function assertCollection(amount, outstanding) {
  assert(
    Number.isSafeInteger(amount) && amount > 0 && amount <= outstanding,
    400,
    'Collection must be positive and cannot exceed this bill’s outstanding balance.'
  );
}
async function customer(db, customerId) {
  const row = (
    await db.query(
      'SELECT id,name,phone,alternate_phone AS "alternatePhone",email,address,notes FROM customers WHERE id=$1',
      [customerId]
    )
  ).rows[0];
  assert(row, 404, 'Customer not found.');
  return row;
}
async function priorMutation(db, orderId, key, action, hash) {
  const row = (
    await db.query(
      'SELECT action,request_hash FROM order_mutations WHERE order_id=$1 AND idempotency_key=$2',
      [orderId, key]
    )
  ).rows[0];
  if (row)
    assert(
      row.action === action && row.request_hash === hash,
      409,
      'This request key was already used for different details.'
    );
  return Boolean(row);
}
async function mutation(db, orderId, key, action, hash) {
  await db.query(
    'INSERT INTO order_mutations(order_id,idempotency_key,action,request_hash) VALUES($1,$2,$3,$4)',
    [orderId, key, action, hash]
  );
}
async function creditForOrder(db, orderId, customerId) {
  const row = (
    await db.query('SELECT * FROM customer_credit_orders WHERE order_id=$1', [
      orderId,
    ])
  ).rows[0];
  assert(
    row && (!customerId || row.customer_id === customerId),
    404,
    'This customer account bill was not found.'
  );
  return row;
}
async function collected(db, creditId) {
  return Number(
    (
      await db.query(
        'SELECT COALESCE(sum(amount_cents),0)::bigint AS amount FROM customer_account_receipts WHERE credit_order_id=$1 AND voided_at IS NULL',
        [creditId]
      )
    ).rows[0].amount
  );
}
async function cashReceipt(db, receipt, orderNumber, user, reverse = false) {
  if (receipt.method !== 'cash') return;
  const shift = (
    await db.query(
      "SELECT id FROM cash_shifts WHERE user_id=$1 AND status='open' FOR UPDATE",
      [user.id]
    )
  ).rows[0];
  await db.query(
    'INSERT INTO cash_entries(shift_id,actor_id,kind,amount_cents,reason,customer_receipt_id) VALUES($1,$2,$3,$4,$5,$6)',
    [
      shift?.id || null,
      user.id,
      reverse ? 'manual_out' : 'manual_in',
      reverse ? -receipt.amount_cents : receipt.amount_cents,
      `${reverse ? 'Voided customer receipt' : 'Customer receipt'} #${receipt.number} · Bill #${orderNumber}`,
      receipt.id,
    ]
  );
}
const ledgerSql = `WITH ledger AS (
 SELECT c.id::text||':charge' AS id,'charge'::text AS kind,c.order_id AS "orderId",o.number AS "orderNumber",NULL::uuid AS "receiptId",'Bill posted to customer account'::text AS description,c.total_cents::bigint AS "debitCents",0::bigint AS "creditCents",c.created_at AS "createdAt",c.created_by_name AS "actorName" FROM customer_credit_orders c JOIN orders o ON o.id=c.order_id WHERE c.customer_id=$1
 UNION ALL SELECT r.id::text,'receipt',c.order_id,o.number,r.id,'Receipt #'||r.number||' · '||upper(r.method),0,r.amount_cents,r.created_at,r.created_by_name FROM customer_account_receipts r JOIN customer_credit_orders c ON c.id=r.credit_order_id JOIN orders o ON o.id=c.order_id WHERE c.customer_id=$1
 UNION ALL SELECT r.id::text||':void','receipt_void',c.order_id,o.number,r.id,'Receipt correction: '||r.void_reason,r.amount_cents,0,r.voided_at,r.voided_by_name FROM customer_account_receipts r JOIN customer_credit_orders c ON c.id=r.credit_order_id JOIN orders o ON o.id=c.order_id WHERE c.customer_id=$1 AND r.voided_at IS NOT NULL
 UNION ALL SELECT c.id::text||':void','void',c.order_id,o.number,NULL::uuid,'Account bill cancelled: '||c.void_reason,0,c.total_cents,c.voided_at,c.voided_by_name FROM customer_credit_orders c JOIN orders o ON o.id=c.order_id WHERE c.customer_id=$1 AND c.status='void'
 UNION ALL SELECT c.id::text||':refund','refund',c.order_id,o.number,NULL::uuid,'Bill refunded; collected payment returned',c.total_cents,c.total_cents,c.refunded_at,c.refunded_by_name FROM customer_credit_orders c JOIN orders o ON o.id=c.order_id WHERE c.customer_id=$1 AND c.status='refunded'
), numbered AS(SELECT *,sum("debitCents"-"creditCents") OVER(ORDER BY "createdAt",id)::bigint AS "balanceCents" FROM ledger)`;
customerAccountsRouter.get('/customer-accounts', operate, async (req, res) => {
  const v = parse(customerAccountSchemas.query, req.query);
  res.json(
    await transaction(async (db) => {
      await db.query(
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
      );
      const phoneDigits = v.q.replace(/\D/g, '');
      const filter =
        "WHERE $1='' OR strpos(lower(c.name),lower($1))>0 OR strpos(lower(c.phone),lower($1))>0 OR strpos(lower(c.alternate_phone),lower($1))>0 OR strpos(lower(c.email),lower($1))>0 OR ($2<>'' AND (strpos(regexp_replace(c.phone,'[^0-9]','','g'),$2)>0 OR strpos(regexp_replace(c.alternate_phone,'[^0-9]','','g'),$2)>0))";
      const total = Number(
        (
          await db.query(
            `SELECT count(*) AS total FROM customers c ${filter}`,
            [v.q, phoneDigits]
          )
        ).rows[0].total
      );
      const rows = (
        await db.query(
          `SELECT c.id AS "customerId",c.name,c.phone,c.alternate_phone AS "alternatePhone",c.email,COALESCE(a.outstanding,0)::bigint AS "outstandingCents",COALESCE(a.bill_count,0)::integer AS "creditBillsCount",COALESCE(a.open_count,0)::integer AS "openBillsCount" FROM customers c LEFT JOIN LATERAL(SELECT count(*) AS bill_count,count(*) FILTER(WHERE b.status='open') AS open_count,sum(b.total_cents-COALESCE(r.collected,0)) FILTER(WHERE b.status='open') AS outstanding FROM customer_credit_orders b LEFT JOIN LATERAL(SELECT sum(amount_cents) AS collected FROM customer_account_receipts WHERE credit_order_id=b.id AND voided_at IS NULL)r ON true WHERE b.customer_id=c.id)a ON true ${filter} ORDER BY c.name,c.id LIMIT $3 OFFSET $4`,
          [v.q, phoneDigits, v.pageSize, (v.page - 1) * v.pageSize]
        )
      ).rows;
      return {
        items: rows.map((r) => ({
          ...r,
          outstandingCents: Number(r.outstandingCents),
        })),
        total,
        page: v.page,
        pageSize: v.pageSize,
      };
    })
  );
});
customerAccountsRouter.get(
  '/customer-accounts/:id',
  operate,
  async (req, res) => {
    const customerId = parse(id, req.params.id),
      v = parse(customerAccountSchemas.detail, req.query),
      args = [customerId, v.pageSize, (v.page - 1) * v.pageSize];
    res.json(
      await transaction(async (db) => {
        await db.query(
          'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
        );
        const guest = await customer(db, customerId),
          summary = await accountSummary(db, customerId);
        const bills = (
          await db.query(
            `${creditSelect} WHERE c.customer_id=$1 ORDER BY c.created_at DESC,c.id DESC LIMIT $2 OFFSET $3`,
            args
          )
        ).rows.map(creditView);
        const receipts = (
          await db.query(
            `${receiptSelect} WHERE c.customer_id=$1 ORDER BY r.created_at DESC,r.number DESC LIMIT $2 OFFSET $3`,
            args
          )
        ).rows.map(receiptView);
        const ledger = (
          await db.query(
            `${ledgerSql} SELECT * FROM numbered ORDER BY "createdAt" DESC,id DESC LIMIT $2 OFFSET $3`,
            args
          )
        ).rows.map((r) => ({
          ...r,
          orderNumber: Number(r.orderNumber),
          debitCents: Number(r.debitCents),
          creditCents: Number(r.creditCents),
          balanceCents: Number(r.balanceCents),
        }));
        const totals = (
          await db.query(
            `SELECT (SELECT count(*) FROM customer_credit_orders WHERE customer_id=$1)::integer AS "billsTotal",(SELECT count(*) FROM customer_account_receipts r JOIN customer_credit_orders c ON c.id=r.credit_order_id WHERE c.customer_id=$1)::integer AS "receiptsTotal"`,
            [customerId]
          )
        ).rows[0];
        const ledgerTotal = Number(
          (
            await db.query(
              `${ledgerSql} SELECT count(*) AS count FROM numbered`,
              [customerId]
            )
          ).rows[0].count
        );
        return {
          customer: guest,
          summary,
          bills,
          receipts,
          ledger,
          pagination: {
            page: v.page,
            pageSize: v.pageSize,
            ...totals,
            ledgerTotal,
          },
        };
      })
    );
  }
);
customerAccountsRouter.post(
  '/orders/:id/account',
  operate,
  async (req, res) => {
    const orderId = parse(id, req.params.id),
      v = parse(customerAccountSchemas.post, req.body),
      hash = requestHash(v);
    res.json(
      await transaction(async (db) => {
        const order = await lockOrder(db, orderId);
        if (
          await priorMutation(
            db,
            orderId,
            v.idempotencyKey,
            'account_posted',
            hash
          )
        )
          return getOrder(orderId, db);
        assertActive(order);
        assert(
          order.customer_id,
          400,
          'Choose a saved customer before posting this bill to an account.'
        );
        assert(
          order.total_cents > 0,
          400,
          'Settle a zero-value bill using the payment action.'
        );
        assert(
          !(
            await db.query(
              'SELECT id FROM payments WHERE order_id=$1 AND NOT voided',
              [orderId]
            )
          ).rowCount,
          409,
          'This bill already contains a payment.'
        );
        await customer(db, order.customer_id);
        await db.query(
          'INSERT INTO customer_credit_orders(order_id,customer_id,total_cents,due_on,notes,created_by,created_by_name) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [
            orderId,
            order.customer_id,
            order.total_cents,
            v.dueOn || null,
            v.notes,
            req.user.id,
            req.user.name,
          ]
        );
        await db.query(
          "UPDATE orders SET status='completed',updated_at=now() WHERE id=$1",
          [orderId]
        );
        await mutation(db, orderId, v.idempotencyKey, 'account_posted', hash);
        await recordOrderAction(db, req.user, orderId, 'account.posted', {
          customerId: order.customer_id,
          totalCents: order.total_cents,
          dueOn: v.dueOn || null,
          notes: v.notes,
        });
        return getOrder(orderId, db);
      })
    );
  }
);
customerAccountsRouter.post(
  '/customer-accounts/:id/receipts',
  operate,
  async (req, res) => {
    const customerId = parse(id, req.params.id),
      v = parse(customerAccountSchemas.receipt, req.body),
      hash = requestHash({ customerId, ...v });
    let replay = false;
    const result = await transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        `customer-receipt:${req.user.id}:${v.idempotencyKey}`,
      ]);
      const prior = (
        await db.query(
          'SELECT id,request_hash FROM customer_account_receipts WHERE created_by=$1 AND idempotency_key=$2',
          [req.user.id, v.idempotencyKey]
        )
      ).rows[0];
      if (prior) {
        assert(
          prior.request_hash === hash,
          409,
          'This receipt key was used with different payment details.'
        );
        replay = true;
        return {
          receipt: await getReceipt(db, prior.id),
          order: await getOrder(v.orderId, db),
          summary: await accountSummary(db, customerId),
        };
      }
      const order = await lockOrder(db, v.orderId),
        credit = await creditForOrder(db, order.id, customerId);
      assert(
        credit.status === 'open' &&
          order.status === 'completed' &&
          order.payment_status === 'unpaid',
        409,
        'Only an outstanding account bill can receive a payment.'
      );
      const already = await collected(db, credit.id);
      assertCollection(v.amountCents, credit.total_cents - already);
      const payment = (
        await db.query(
          'INSERT INTO payments(order_id,method,amount_cents) VALUES($1,$2,$3) RETURNING id',
          [order.id, v.method, v.amountCents]
        )
      ).rows[0];
      const receipt = (
        await db.query(
          'INSERT INTO customer_account_receipts(credit_order_id,payment_id,amount_cents,method,reference,notes,idempotency_key,request_hash,created_by,created_by_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
          [
            credit.id,
            payment.id,
            v.amountCents,
            v.method,
            v.reference,
            v.notes,
            v.idempotencyKey,
            hash,
            req.user.id,
            req.user.name,
          ]
        )
      ).rows[0];
      const remaining = credit.total_cents - already - v.amountCents;
      if (remaining === 0) {
        await db.query(
          "UPDATE customer_credit_orders SET status='paid' WHERE id=$1",
          [credit.id]
        );
        await db.query(
          "UPDATE orders SET payment_status='paid',settled_at=now(),updated_at=now() WHERE id=$1",
          [order.id]
        );
        const { awardLoyalty } = await import('../addons/addons.routes.js');
        await awardLoyalty(db, order.id, req.user.id);
        await recordOrderAction(db, req.user, order.id, 'order.paid', {
          source: 'customer_account',
          totalCents: order.total_cents,
          receiptId: receipt.id,
        });
      } else
        await db.query('UPDATE orders SET updated_at=now() WHERE id=$1', [
          order.id,
        ]);
      await cashReceipt(db, receipt, order.number, req.user);
      await recordOrderAction(db, req.user, order.id, 'account.collected', {
        receiptId: receipt.id,
        receiptNumber: Number(receipt.number),
        method: v.method,
        amountCents: v.amountCents,
        outstandingCents: remaining,
      });
      return {
        receipt: await getReceipt(db, receipt.id),
        order: await getOrder(order.id, db),
        summary: await accountSummary(db, customerId),
      };
    });
    res.status(replay ? 200 : 201).json(result);
  }
);
customerAccountsRouter.post(
  '/customer-accounts/:id/receipts/:receiptId/void',
  manage,
  async (req, res) => {
    const customerId = parse(id, req.params.id),
      receiptId = parse(id, req.params.receiptId),
      v = parse(customerAccountSchemas.void, req.body),
      hash = requestHash({ customerId, receiptId, ...v });
    res.json(
      await transaction(async (db) => {
        const receiptInfo = await getReceipt(db, receiptId);
        assert(
          receiptInfo.customerId === customerId,
          404,
          'Customer receipt not found.'
        );
        const order = await lockOrder(db, receiptInfo.orderId);
        if (
          await priorMutation(
            db,
            order.id,
            v.idempotencyKey,
            'account_receipt_void',
            hash
          )
        )
          return {
            receipt: await getReceipt(db, receiptId),
            order: await getOrder(order.id, db),
            summary: await accountSummary(db, customerId),
          };
        const credit = await creditForOrder(db, order.id, customerId);
        assert(
          credit.status === 'open' && order.payment_status === 'unpaid',
          409,
          'A fully paid bill requires a full bill refund; its receipts cannot be individually voided.'
        );
        const receipt = (
          await db.query(
            'SELECT * FROM customer_account_receipts WHERE id=$1 FOR UPDATE',
            [receiptId]
          )
        ).rows[0];
        assert(!receipt.voided_at, 409, 'This receipt was already voided.');
        await db.query(
          'UPDATE customer_account_receipts SET voided_at=clock_timestamp(),void_reason=$1,voided_by_name=$2 WHERE id=$3',
          [v.reason, req.user.name, receiptId]
        );
        await db.query('UPDATE payments SET voided=true WHERE id=$1', [
          receipt.payment_id,
        ]);
        await cashReceipt(db, receipt, order.number, req.user, true);
        await mutation(
          db,
          order.id,
          v.idempotencyKey,
          'account_receipt_void',
          hash
        );
        await recordOrderAction(
          db,
          req.user,
          order.id,
          'account.receipt_voided',
          { receiptId, amountCents: receipt.amount_cents, reason: v.reason }
        );
        return {
          receipt: await getReceipt(db, receiptId),
          order: await getOrder(order.id, db),
          summary: await accountSummary(db, customerId),
        };
      })
    );
  }
);
customerAccountsRouter.post(
  '/orders/:id/account/void',
  manage,
  async (req, res) => {
    const orderId = parse(id, req.params.id),
      v = parse(customerAccountSchemas.void, req.body),
      hash = requestHash(v);
    res.json(
      await transaction(async (db) => {
        await db.query(
          "SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))"
        );
        const order = await lockOrder(db, orderId);
        if (
          await priorMutation(
            db,
            orderId,
            v.idempotencyKey,
            'account_void',
            hash
          )
        )
          return getOrder(orderId, db);
        const credit = await creditForOrder(db, orderId);
        assert(
          credit.status === 'open' && order.payment_status === 'unpaid',
          409,
          'Only an outstanding account bill can be cancelled.'
        );
        assert(
          !order.pickup_collected_at,
          409,
          'This takeaway order has already been collected. Settle its account and use a full bill refund if a correction is needed.'
        );
        assert(
          (await collected(db, credit.id)) === 0,
          409,
          'Void its receipts before cancelling this account bill.'
        );
        await cancelUnpaidOrder(db, order, req.user, v.reason, {
          credit: true,
        });
        await db.query(
          "UPDATE customer_credit_orders SET status='void',voided_at=clock_timestamp(),void_reason=$1,voided_by_name=$2 WHERE id=$3",
          [v.reason, req.user.name, credit.id]
        );
        await mutation(db, orderId, v.idempotencyKey, 'account_void', hash);
        await recordOrderAction(db, req.user, orderId, 'account.voided', {
          reason: v.reason,
          totalCents: credit.total_cents,
        });
        return getOrder(orderId, db);
      })
    );
  }
);
// Called inside the existing fully-paid order refund transaction, under its row lock.
export async function markAccountRefunded(db, orderId, user) {
  await db.query(
    "UPDATE customer_credit_orders SET status='refunded',refunded_at=clock_timestamp(),refunded_by_name=$1 WHERE order_id=$2 AND status='paid'",
    [user.name, orderId]
  );
}
