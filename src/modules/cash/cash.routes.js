import { hasPermission } from '../access/permissions.js';
import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction, readTransaction } from '../../db/pool.js';
import { operate, manage } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { id, parse } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';

export const cashReportsRouter = Router();
const cents = z.number().int().min(0).max(2147483647);
export const cashSchemas = {
  open: z
    .object({
      openingFloatCents: cents,
      notes: z.string().trim().max(1000).default(''),
      idempotencyKey: id,
    })
    .strict(),
  entry: z
    .object({
      kind: z.enum(['manual_in', 'manual_out']),
      amountCents: cents.positive(),
      reason: z.string().trim().min(3).max(500),
      idempotencyKey: id,
    })
    .strict(),
  close: z
    .object({
      countedCents: cents,
      reason: z.string().trim().max(1000).default(''),
    })
    .strict(),
};
const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const manager = (user) => hasPermission(user, 'cash.all');
function canRead(user, shift) {
  assert(
    manager(user) || shift.user_id === user.id,
    403,
    'You can only access your own cash shifts.'
  );
}
const shiftSelect = `SELECT s.id,s.user_id AS "userId",s.user_name AS "userName",s.opening_float_cents AS "openingFloatCents",s.status,s.notes,s.opened_at AS "openedAt",s.closed_at AS "closedAt",s.counted_cents AS "countedCents",s.difference_cents::float8 AS "differenceCents",s.closing_reason AS "closingReason",COALESCE(s.expected_cents,s.opening_float_cents+COALESCE(sum(e.amount_cents),0))::float8 AS "expectedCents",COALESCE(sum(e.amount_cents) FILTER(WHERE e.kind='sale'),0)::float8 AS "cashSalesCents",COALESCE(-sum(e.amount_cents) FILTER(WHERE e.kind='refund'),0)::float8 AS "cashRefundsCents",COALESCE(sum(e.amount_cents) FILTER(WHERE e.kind='manual_in'),0)::float8 AS "cashInCents",COALESCE(-sum(e.amount_cents) FILTER(WHERE e.kind='manual_out'),0)::float8 AS "cashOutCents" FROM cash_shifts s LEFT JOIN cash_entries e ON e.shift_id=s.id`;
async function getShift(db, shiftId) {
  const row = (
    await db.query(`${shiftSelect} WHERE s.id=$1 GROUP BY s.id`, [shiftId])
  ).rows[0];
  assert(row, 404, 'Cash shift not found.');
  return row;
}
async function lockShift(db, shiftId) {
  const row = (
    await db.query('SELECT * FROM cash_shifts WHERE id=$1 FOR UPDATE', [
      shiftId,
    ])
  ).rows[0];
  assert(row, 404, 'Cash shift not found.');
  return row;
}
async function recordCash(db, orderId, actorId, kind) {
  const order = (
    await db.query(
      'SELECT payment_status,refund_reason FROM orders WHERE id=$1',
      [orderId]
    )
  ).rows[0];
  if (
    !order ||
    order.payment_status !== (kind === 'sale' ? 'paid' : 'refunded')
  )
    return;
  const cash = Number(
    (
      await db.query(
        "SELECT COALESCE(sum(amount_cents),0)::bigint AS total FROM payments WHERE order_id=$1 AND method='cash' AND NOT voided",
        [orderId]
      )
    ).rows[0].total
  );
  if (cash === 0) return;
  assert(
    Number.isSafeInteger(cash) && cash <= 2147483647,
    409,
    'Cash payment is too large.'
  );
  const shift = (
    await db.query(
      "SELECT id FROM cash_shifts WHERE user_id=$1 AND status='open' FOR UPDATE",
      [actorId]
    )
  ).rows[0];
  await db.query(
    'INSERT INTO cash_entries(shift_id,actor_id,order_id,kind,amount_cents,reason) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(order_id,kind) DO NOTHING',
    [
      shift?.id || null,
      actorId,
      orderId,
      kind,
      kind === 'sale' ? cash : -cash,
      kind === 'sale'
        ? 'Cash payment recorded'
        : order.refund_reason || 'Cash refund recorded',
    ]
  );
}
export const recordCashPayment = (db, orderId, actorId) =>
  recordCash(db, orderId, actorId, 'sale');
export const recordCashRefund = (db, orderId, actorId) =>
  recordCash(db, orderId, actorId, 'refund');

cashReportsRouter.get('/cash-shifts', operate, async (req, res) => {
  const scope = manager(req.user) ? '' : 'WHERE s.user_id=$1',
    args = manager(req.user) ? [] : [req.user.id];
  const items = (
    await pool.query(
      `${shiftSelect} ${scope} GROUP BY s.id ORDER BY s.opened_at DESC,s.id DESC LIMIT 100`,
      args
    )
  ).rows;
  const open = (
    await pool.query(
      "SELECT id FROM cash_shifts WHERE user_id=$1 AND status='open'",
      [req.user.id]
    )
  ).rows[0];
  const unassigned = (
    await pool.query(
      `SELECT count(*)::integer AS count,COALESCE(sum(amount_cents),0)::float8 AS "netCents" FROM cash_entries WHERE shift_id IS NULL ${manager(req.user) ? '' : 'AND actor_id=$1'}`,
      args
    )
  ).rows[0];
  res.json({
    items,
    current: open ? await getShift(pool, open.id) : null,
    unassigned,
  });
});
cashReportsRouter.get('/cash-unassigned', operate, async (req, res) => {
  const args = manager(req.user) ? [] : [req.user.id];
  const entries = (
    await pool.query(
      `SELECT e.id,e.kind,e.amount_cents AS "amountCents",e.reason,e.order_id AS "orderId",o.number AS "orderNumber",u.name AS "actorName",e.created_at AS "createdAt" FROM cash_entries e LEFT JOIN orders o ON o.id=e.order_id JOIN users u ON u.id=e.actor_id WHERE e.shift_id IS NULL ${manager(req.user) ? '' : 'AND e.actor_id=$1'} ORDER BY e.created_at DESC,e.id DESC LIMIT 500`,
      args
    )
  ).rows.map((row) => ({
    ...row,
    orderNumber: row.orderNumber === null ? null : Number(row.orderNumber),
  }));
  res.json(entries);
});
cashReportsRouter.get('/cash-shifts/:id', operate, async (req, res) => {
  const shiftId = parse(id, req.params.id),
    shift = await getShift(pool, shiftId);
  canRead(req.user, { user_id: shift.userId });
  const entries = (
    await pool.query(
      `SELECT e.id,e.kind,e.amount_cents AS "amountCents",e.reason,e.order_id AS "orderId",o.number AS "orderNumber",u.name AS "actorName",e.created_at AS "createdAt" FROM cash_entries e LEFT JOIN orders o ON o.id=e.order_id JOIN users u ON u.id=e.actor_id WHERE e.shift_id=$1 ORDER BY e.created_at,e.id`,
      [shiftId]
    )
  ).rows.map((row) => ({
    ...row,
    orderNumber: row.orderNumber === null ? null : Number(row.orderNumber),
  }));
  res.json({ shift, entries });
});
cashReportsRouter.post('/cash-shifts', operate, async (req, res) => {
  const v = parse(cashSchemas.open, req.body),
    requestHash = hash(v);
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `cash-shift:${req.user.id}`,
    ]);
    const previous = (
      await db.query(
        'SELECT id,request_hash FROM cash_shifts WHERE user_id=$1 AND opening_key=$2',
        [req.user.id, v.idempotencyKey]
      )
    ).rows[0];
    if (previous) {
      assert(
        previous.request_hash === requestHash,
        409,
        'This request key was already used for another opening count.'
      );
      return { shift: await getShift(db, previous.id), replay: true };
    }
    assert(
      !(
        await db.query(
          "SELECT id FROM cash_shifts WHERE user_id=$1 AND status='open'",
          [req.user.id]
        )
      ).rowCount,
      409,
      'Close your current cash shift before opening another.'
    );
    const shiftId = (
      await db.query(
        'INSERT INTO cash_shifts(user_id,user_name,opening_float_cents,notes,opening_key,request_hash) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [
          req.user.id,
          req.user.name,
          v.openingFloatCents,
          v.notes,
          v.idempotencyKey,
          requestHash,
        ]
      )
    ).rows[0].id;
    await audit(db, req.user.id, 'cash_shift.opened', 'cash_shift', shiftId);
    return { shift: await getShift(db, shiftId), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.shift);
});
cashReportsRouter.post(
  '/cash-shifts/:id/entries',
  operate,
  async (req, res) => {
    const shiftId = parse(id, req.params.id),
      v = parse(cashSchemas.entry, req.body),
      requestHash = hash({ ...v, shiftId });
    const result = await transaction(async (db) => {
      const shift = await lockShift(db, shiftId);
      assert(
        shift.user_id === req.user.id,
        403,
        'Cash movements must be recorded in your own shift.'
      );
      const previous = (
        await db.query(
          'SELECT request_hash FROM cash_entries WHERE actor_id=$1 AND idempotency_key=$2',
          [req.user.id, v.idempotencyKey]
        )
      ).rows[0];
      if (previous) {
        assert(
          previous.request_hash === requestHash,
          409,
          'This request key was used for a different cash movement.'
        );
        return { shift: await getShift(db, shiftId), replay: true };
      }
      assert(
        shift.status === 'open',
        409,
        'This cash shift is already closed.'
      );
      await db.query(
        'INSERT INTO cash_entries(shift_id,actor_id,kind,amount_cents,reason,idempotency_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [
          shiftId,
          req.user.id,
          v.kind,
          v.kind === 'manual_in' ? v.amountCents : -v.amountCents,
          v.reason,
          v.idempotencyKey,
          requestHash,
        ]
      );
      await audit(db, req.user.id, `cash.${v.kind}`, 'cash_shift', shiftId);
      return { shift: await getShift(db, shiftId), replay: false };
    });
    res.status(result.replay ? 200 : 201).json(result.shift);
  }
);
cashReportsRouter.post('/cash-shifts/:id/close', operate, async (req, res) => {
  const shiftId = parse(id, req.params.id),
    v = parse(cashSchemas.close, req.body);
  res.json(
    await transaction(async (db) => {
      const shift = await lockShift(db, shiftId);
      canRead(req.user, shift);
      if (shift.status === 'closed') {
        assert(
          shift.counted_cents === v.countedCents &&
            shift.closing_reason === v.reason,
          409,
          'This shift was already closed with a different count or reason.'
        );
        return getShift(db, shiftId);
      }
      const current = await getShift(db, shiftId),
        difference = v.countedCents - current.expectedCents;
      assert(
        Number.isSafeInteger(current.expectedCents),
        409,
        'Cash shift total exceeds the supported range.'
      );
      assert(
        difference === 0 || v.reason.length >= 3,
        400,
        'Explain the difference between expected and counted cash.'
      );
      await db.query(
        "UPDATE cash_shifts SET status='closed',closed_at=now(),counted_cents=$1,expected_cents=$2,difference_cents=$3,closing_reason=$4 WHERE id=$5",
        [v.countedCents, current.expectedCents, difference, v.reason, shiftId]
      );
      await audit(db, req.user.id, 'cash_shift.closed', 'cash_shift', shiftId);
      return getShift(db, shiftId);
    })
  );
});

function isoDay(value) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}
function validDay(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith('0000-') &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
export function reportDates(query = {}) {
  const from = query.from || isoDay(new Date(Date.now() - 6 * 86400000)),
    to = query.to || isoDay(new Date());
  assert(
    validDay(from) && validDay(to) && from <= to,
    400,
    'Choose valid report dates with the start before the end.'
  );
  assert(
    (Date.parse(to) - Date.parse(from)) / 86400000 <= 366,
    400,
    'Reports may cover at most 367 days.'
  );
  return { from, to };
}
const range = (column) =>
  `${column} >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND ${column} < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
const settled = `${range('o.settled_at')} AND o.payment_status IN ('paid','refunded')`;
const refunded = `${range('o.refunded_at')} AND o.payment_status='refunded'`;
const cancelled = `${range('o.updated_at')} AND o.status='cancelled'`;
export async function operationalReports(db, dates) {
  const args = [dates.from, dates.to];
  const queries = [
    () =>
      db.query(
        `SELECT count(*)::integer AS "settledBills",COALESCE(sum(total_cents),0)::float8 AS "settledSalesCents",COALESCE(sum(tax_cents),0)::float8 AS "taxChargedCents",COALESCE(sum(discount_cents),0)::float8 AS "discountsCents" FROM orders o WHERE ${settled}`,
        args
      ),
    () =>
      db.query(
        `SELECT count(*)::integer AS "refundsCount",COALESCE(sum(total_cents),0)::float8 AS "refundsCents",COALESCE(sum(tax_cents),0)::float8 AS "taxRefundedCents" FROM orders o WHERE ${refunded}`,
        args
      ),
    () =>
      db.query(
        `SELECT count(*)::integer AS "cancelledBills",COALESCE(sum(total_cents),0)::float8 AS "cancelledValueCents" FROM orders o WHERE ${cancelled}`,
        args
      ),
    () =>
      db.query(
        `SELECT tax_rate_bps AS "taxRateBps",count(*)::integer AS bills,sum(subtotal_cents)::float8 AS "subtotalCents",sum(discount_cents)::float8 AS "discountCents",sum(tax_cents)::float8 AS "taxCents",sum(round_off_cents)::float8 AS "roundOffCents",sum(total_cents)::float8 AS "totalCents" FROM orders o WHERE ${settled} GROUP BY tax_rate_bps ORDER BY tax_rate_bps`,
        args
      ),
    () =>
      db.query(
        `SELECT id,number,settled_at AS "settledAt",customer_name AS "customerName",coupon_code AS "couponCode",discount_cents AS "discountCents",loyalty_discount_cents AS "loyaltyDiscountCents",total_cents AS "totalCents" FROM orders o WHERE ${settled} AND discount_cents>0 ORDER BY settled_at DESC,number DESC`,
        args
      ),
    () =>
      db.query(
        `SELECT o.id,o.number,o.updated_at AS "cancelledAt",o.cancellation_reason AS reason,o.total_cents AS "totalCents",COALESCE(e.actor_name,u.name) AS "staffName" FROM orders o JOIN users u ON u.id=o.created_by LEFT JOIN LATERAL(SELECT actor_name FROM order_events WHERE order_id=o.id AND action='order.cancelled' ORDER BY created_at DESC LIMIT 1)e ON true WHERE ${cancelled} ORDER BY o.updated_at DESC,o.number DESC`,
        args
      ),
    () =>
      db.query(
        `SELECT COALESCE(e.actor_id,u.id) AS "userId",COALESCE(e.actor_name,u.name) AS "staffName",count(*)::integer AS bills,sum(o.total_cents)::float8 AS "salesCents",sum(o.discount_cents)::float8 AS "discountsCents" FROM orders o JOIN users u ON u.id=o.created_by LEFT JOIN LATERAL(SELECT actor_id,actor_name FROM order_events WHERE order_id=o.id AND action='order.paid' ORDER BY created_at DESC LIMIT 1)e ON true WHERE ${settled} GROUP BY 1,2 ORDER BY "salesCents" DESC,"staffName"`,
        args
      ),
    () =>
      db.query(
        `SELECT i.id AS "inventoryId",i.name,i.unit,COALESCE(sum(m.quantity) FILTER(WHERE m.quantity>0),0)::float8 AS "inQuantity",COALESCE(-sum(m.quantity) FILTER(WHERE m.quantity<0),0)::float8 AS "outQuantity",sum(m.quantity)::float8 AS "netQuantity" FROM inventory_movements m JOIN inventory i ON i.id=m.inventory_id WHERE ${range('m.created_at')} GROUP BY i.id ORDER BY i.name`,
        args
      ),
  ];
  const results = [];
  for (const query of queries) results.push(await query());
  const [sales, refunds, cancels, tax, discounts, cancellations, staff, stock] =
    results;
  const summary = { ...sales.rows[0], ...refunds.rows[0], ...cancels.rows[0] };
  summary.netSalesMovementCents =
    summary.settledSalesCents - summary.refundsCents;
  return {
    ...dates,
    summary,
    tax: tax.rows,
    discounts: discounts.rows.map((row) => ({
      ...row,
      number: Number(row.number),
    })),
    cancellations: cancellations.rows.map((row) => ({
      ...row,
      number: Number(row.number),
    })),
    staff: staff.rows,
    stock: stock.rows,
  };
}
async function consistentReport(dates) {
  return readTransaction(async (db) => {
    return operationalReports(db, dates);
  });
}
cashReportsRouter.get('/reports/operations', manage, async (req, res) =>
  res.json(await consistentReport(reportDates(req.query)))
);
export function csvCell(value) {
  let text =
    value === null || value === undefined
      ? ''
      : value instanceof Date
        ? value.toISOString()
        : String(value);
  if (typeof value === 'string' && /^[\s]*[=+\-@]/.test(text))
    text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
const csvColumns = {
  tax: [
    'taxRateBps',
    'bills',
    'subtotalCents',
    'discountCents',
    'taxCents',
    'roundOffCents',
    'totalCents',
  ],
  discounts: [
    'number',
    'settledAt',
    'customerName',
    'couponCode',
    'discountCents',
    'loyaltyDiscountCents',
    'totalCents',
  ],
  cancellations: ['number', 'cancelledAt', 'reason', 'totalCents', 'staffName'],
  staff: ['staffName', 'bills', 'salesCents', 'discountsCents'],
  stock: ['name', 'unit', 'inQuantity', 'outQuantity', 'netQuantity'],
};
cashReportsRouter.get('/reports/operations.csv', manage, async (req, res) => {
  const section = req.query.section;
  assert(
    typeof section === 'string' && Object.hasOwn(csvColumns, section),
    400,
    'Choose tax, discounts, cancellations, staff or stock.'
  );
  const dates = reportDates(req.query),
    report = await consistentReport(dates),
    columns = csvColumns[section];
  const csv = [
    columns.map(csvCell).join(','),
    ...report[section].map((row) =>
      columns.map((key) => csvCell(row[key])).join(',')
    ),
  ].join('\r\n');
  res
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set(
      'Content-Disposition',
      `attachment; filename="tavomint-${section}-${dates.from}-${dates.to}.csv"`
    )
    .send(`\uFEFF${csv}\r\n`);
});
