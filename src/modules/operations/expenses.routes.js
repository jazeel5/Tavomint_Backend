import { Router } from 'express';
import { pool, transaction } from '../../db/pool.js';
import { manage } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { operationsSchemas, uuid, reasonSchema } from './operations.schemas.js';
import { range, hash } from './operations.helpers.js';
export const expensesRouter = Router();
const expenseSelect = `SELECT e.id,to_char(e.incurred_on,'YYYY-MM-DD') AS "incurredOn",e.category,e.description,e.payee,e.method,e.amount_cents AS "amountCents",e.voided,e.void_reason AS "voidReason",e.created_at AS "createdAt",e.salary_month_id AS "salaryMonthId",u.name AS "createdByName" FROM expenses e JOIN users u ON u.id=e.created_by`;
expensesRouter.get('/expenses', manage, async (req, res) => {
  const { from, to } = range(req.query);
  const where =
    'WHERE ($1::date IS NULL OR e.incurred_on>=$1) AND ($2::date IS NULL OR e.incurred_on<=$2)';
  const [items, summary] = await Promise.all([
    pool.query(
      `${expenseSelect} ${where} ORDER BY e.incurred_on DESC,e.created_at DESC LIMIT 500`,
      [from, to]
    ),
    pool.query(
      `SELECT COALESCE(SUM(e.amount_cents) FILTER (WHERE NOT e.voided),0)::bigint AS total,COUNT(*)::integer AS count FROM expenses e ${where}`,
      [from, to]
    ),
  ]);
  res.json({
    items: items.rows,
    totalCents: Number(summary.rows[0].total),
    count: summary.rows[0].count,
  });
});
expensesRouter.post('/expenses', manage, async (req, res) => {
  const value = operationsSchemas.expense.parse(req.body),
    requestHash = hash(value);
  let replay = false;
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `expense:${req.user.id}:${value.idempotencyKey}`,
    ]);
    const existing = (
      await db.query(
        'SELECT id,request_hash FROM expenses WHERE created_by=$1 AND idempotency_key=$2',
        [req.user.id, value.idempotencyKey]
      )
    ).rows[0];
    if (existing) {
      assert(
        existing.request_hash === requestHash,
        409,
        'This request key was already used with different expense details.'
      );
      replay = true;
      return (await db.query(`${expenseSelect} WHERE e.id=$1`, [existing.id]))
        .rows[0];
    }
    const { rows } = await db.query(
      'INSERT INTO expenses(incurred_on,category,description,payee,method,amount_cents,idempotency_key,request_hash,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [
        value.incurredOn,
        value.category,
        value.description,
        value.payee,
        value.method,
        value.amountCents,
        value.idempotencyKey,
        requestHash,
        req.user.id,
      ]
    );
    await audit(db, req.user.id, 'expense.created', 'expense', rows[0].id);
    return (await db.query(`${expenseSelect} WHERE e.id=$1`, [rows[0].id]))
      .rows[0];
  });
  res.status(replay ? 200 : 201).json(result);
});
expensesRouter.post('/expenses/:id/void', manage, async (req, res) => {
  const expenseId = uuid.parse(req.params.id),
    value = reasonSchema.parse(req.body);
  const result = await transaction(async (db) => {
    const expense = (
      await db.query('SELECT * FROM expenses WHERE id=$1 FOR UPDATE', [
        expenseId,
      ])
    ).rows[0];
    assert(expense, 404, 'Expense not found.');
    assert(
      !expense.salary_month_id,
      409,
      'This expense belongs to a salary month. Correct it from Employee accounts so salary and expense history stay consistent.'
    );
    assert(!expense.voided, 409, 'This expense is already voided.');
    await db.query(
      'UPDATE expenses SET voided=true,void_reason=$1 WHERE id=$2',
      [value.reason, expenseId]
    );
    await audit(db, req.user.id, 'expense.voided', 'expense', expenseId);
    return (await db.query(`${expenseSelect} WHERE e.id=$1`, [expenseId]))
      .rows[0];
  });
  res.json(result);
});
