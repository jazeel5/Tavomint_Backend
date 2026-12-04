import { Router } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { manage } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { id, parse, phoneSchema } from '../../shared/validation.js';

import {
  indiaDay,
  validPayrollDay,
  attendanceEmployeeSelect,
  readAttendance,
  validateAttendancePeriod,
} from './attendance.js';

export const payrollRouter = Router();
payrollRouter.use(['/employees', '/salary-months', '/employee-ledger'], manage);
const MAX_CENTS = 2147483647;
const cents = z.number().int().min(0).max(MAX_CENTS);
const note = z.string().trim().max(1000).default('');
const method = z.enum(['cash', 'upi', 'bank', 'card']);
export { indiaDay, validPayrollDay } from './attendance.js';
const day = z
  .string()
  .refine(validPayrollDay, 'Choose a valid date between 2000 and 2099.');
const monthSchema = z
  .string()
  .regex(
    /^20\d{2}-(0[1-9]|1[0-2])$/,
    'Choose a valid month between 2000 and 2099.'
  );
const profileFields = {
  name: z.string().trim().min(1).max(120),
  phone: phoneSchema.default(''),
  jobTitle: z.string().trim().max(120).default(''),
  notes: note,
  linkedUserId: id.nullable().default(null),
  monthlySalaryCents: cents,
  active: z.boolean().default(true),
  attendanceStartOn: day.nullable().optional(),
  attendanceEndOn: day.nullable().optional(),
};
const paymentFields = {
  amountCents: cents,
  method,
  paidOn: day,
  reference: z.string().trim().max(120).default(''),
  notes: note,
  idempotencyKey: id,
};
export const payrollSchemas = {
  createEmployee: z.object({ ...profileFields, idempotencyKey: id }).strict(),
  updateEmployee: z
    .object({ ...profileFields, revision: z.number().int().positive() })
    .strict(),
  month: z
    .object({
      month: monthSchema,
      attendanceVersion: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      allowanceCents: cents.default(0),
      deductionCents: cents.default(0),
      notes: note,
      idempotencyKey: id,
    })
    .strict(),
  payment: z
    .object({ ...paymentFields, advanceRecoveryCents: cents.default(0) })
    .strict()
    .refine(
      (value) =>
        value.amountCents + value.advanceRecoveryCents > 0 &&
        value.amountCents + value.advanceRecoveryCents <= MAX_CENTS,
      'Payment plus advance recovery must be positive and within the supported limit.'
    ),
  advance: z
    .object({ ...paymentFields, amountCents: cents.positive() })
    .strict(),
  void: z
    .object({
      reason: z.string().trim().min(3).max(500),
      confirmMoneyReversed: z.boolean().default(false),
      idempotencyKey: id,
    })
    .strict(),
};
export function salaryNetCents(base, allowance, deduction) {
  assert(
    [base, allowance, deduction].every(
      (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_CENTS
    ),
    400,
    'Salary amounts must be non-negative integer paise.'
  );
  const gross = base + allowance;
  assert(
    gross > 0 && gross <= MAX_CENTS,
    400,
    'Set a positive monthly salary or allowance within the supported limit.'
  );
  assert(
    deduction <= gross,
    400,
    'Deductions cannot exceed salary plus allowance.'
  );
  return gross - deduction;
}
export function assertPayrollSettlement(
  due,
  outstandingAdvance,
  amount,
  recovery
) {
  assert(
    [amount, recovery].every(
      (value) => Number.isSafeInteger(value) && value >= 0
    ),
    400,
    'Payment and recovery must be non-negative integer paise.'
  );
  assert(
    amount + recovery > 0 && amount + recovery <= MAX_CENTS,
    400,
    'Payment plus advance recovery must be positive and within the supported limit.'
  );
  assert(
    amount + recovery <= due,
    409,
    'Payment and recovery exceed this month’s unpaid salary.'
  );
  assert(
    recovery <= outstandingAdvance,
    409,
    'Recovery exceeds the outstanding employee advance.'
  );
}
export function assertPayrollReversal(
  { salaryDueCents, advanceBalanceCents },
  entry,
  monthDueCents
) {
  assert(
    advanceBalanceCents - entry.advance_delta_cents >= 0,
    409,
    'This advance has already been recovered or repaid. Reverse those entries first.'
  );
  assert(
    salaryDueCents - entry.salary_delta_cents >= 0,
    409,
    'This salary amount has already been paid. Reverse its payments first.'
  );
  if (entry.salary_month_id)
    assert(
      monthDueCents - entry.salary_delta_cents >= 0,
      409,
      'This salary month would become overpaid. Reverse its payments first.'
    );
}
const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const employeeSelect = `SELECT e.id,e.linked_user_id AS "linkedUserId",e.name,e.phone,e.job_title AS "jobTitle",e.notes,e.monthly_salary_cents AS "monthlySalaryCents",e.active,e.revision,to_char(e.attendance_start_on,'YYYY-MM-DD') AS "attendanceStartOn",to_char(e.attendance_end_on,'YYYY-MM-DD') AS "attendanceEndOn",e.created_at AS "createdAt",e.updated_at AS "updatedAt",COALESCE((SELECT sum(l.salary_delta_cents) FROM employee_ledger l WHERE l.employee_id=e.id),0)::float8 AS "salaryDueCents",COALESCE((SELECT sum(l.advance_delta_cents) FROM employee_ledger l WHERE l.employee_id=e.id),0)::float8 AS "advanceBalanceCents" FROM employees e`;
const monthSelect = `SELECT m.id,m.employee_id AS "employeeId",m.employee_name AS "employeeName",to_char(m.month,'YYYY-MM') AS month,m.base_salary_cents AS "baseSalaryCents",m.allowance_cents AS "allowanceCents",m.deduction_cents AS "deductionCents",m.net_salary_cents AS "netSalaryCents",m.attendance_deduction_cents AS "attendanceDeductionCents",m.attendance_snapshot AS "attendanceSnapshot",m.notes,m.created_at AS "createdAt",m.voided_at AS "voidedAt",m.void_reason AS "voidReason",x.id AS "expenseId",a.id AS "accrualEntryId",COALESCE((SELECT sum(CASE WHEN l.kind='salary_payment' THEN l.amount_cents WHEN l.kind='reversal' AND o.kind='salary_payment' THEN -l.amount_cents ELSE 0 END) FROM employee_ledger l LEFT JOIN employee_ledger o ON o.id=l.reversal_of WHERE l.salary_month_id=m.id),0)::float8 AS "paidCents",COALESCE((SELECT sum(CASE WHEN l.kind='salary_payment' THEN l.advance_recovery_cents WHEN l.kind='reversal' AND o.kind='salary_payment' THEN -l.advance_recovery_cents ELSE 0 END) FROM employee_ledger l LEFT JOIN employee_ledger o ON o.id=l.reversal_of WHERE l.salary_month_id=m.id),0)::float8 AS "advanceRecoveredCents",COALESCE((SELECT sum(l.salary_delta_cents) FROM employee_ledger l WHERE l.salary_month_id=m.id),0)::float8 AS "dueCents" FROM salary_months m LEFT JOIN expenses x ON x.salary_month_id=m.id LEFT JOIN employee_ledger a ON a.salary_month_id=m.id AND a.kind='salary_accrual'`;
const entrySelect = `SELECT l.id,l.employee_id AS "employeeId",l.employee_name AS "employeeName",l.salary_month_id AS "salaryMonthId",to_char(m.month,'YYYY-MM') AS month,l.kind,l.amount_cents AS "amountCents",l.advance_recovery_cents AS "advanceRecoveryCents",l.salary_delta_cents AS "salaryDeltaCents",l.advance_delta_cents AS "advanceDeltaCents",l.method,to_char(l.paid_on,'YYYY-MM-DD') AS "paidOn",l.reference,l.notes,u.name AS "actorName",l.created_at AS "createdAt",l.reversal_of AS "reversalOf",r.id AS "voidedByEntryId" FROM employee_ledger l JOIN users u ON u.id=l.actor_id LEFT JOIN salary_months m ON m.id=l.salary_month_id LEFT JOIN employee_ledger r ON r.reversal_of=l.id`;
async function getEmployee(db, employeeId) {
  const row = (await db.query(`${employeeSelect} WHERE e.id=$1`, [employeeId]))
    .rows[0];
  assert(row, 404, 'Employee profile not found.');
  assert(
    Number.isSafeInteger(row.salaryDueCents) &&
      Number.isSafeInteger(row.advanceBalanceCents),
    409,
    'Employee account totals exceed the supported range.'
  );
  return row;
}
async function lockEmployee(db, employeeId) {
  const row = (
    await db.query('SELECT * FROM employees WHERE id=$1 FOR UPDATE', [
      employeeId,
    ])
  ).rows[0];
  assert(row, 404, 'Employee profile not found.');
  return row;
}
async function getMonth(db, monthId) {
  const row = (await db.query(`${monthSelect} WHERE m.id=$1`, [monthId]))
    .rows[0];
  assert(row, 404, 'Salary month not found.');
  return row;
}
async function entryResponse(db, entryId) {
  const entry = (await db.query(`${entrySelect} WHERE l.id=$1`, [entryId]))
    .rows[0];
  assert(entry, 404, 'Employee ledger entry not found.');
  const employee = await getEmployee(db, entry.employeeId);
  return {
    entry,
    month: entry.salaryMonthId ? await getMonth(db, entry.salaryMonthId) : null,
    summary: {
      salaryDueCents: employee.salaryDueCents,
      advanceBalanceCents: employee.advanceBalanceCents,
    },
  };
}
async function replayEntry(db, actorId, key, requestHash) {
  const existing = (
    await db.query(
      'SELECT id,request_hash FROM employee_ledger WHERE actor_id=$1 AND idempotency_key=$2',
      [actorId, key]
    )
  ).rows[0];
  if (!existing) return null;
  assert(
    existing.request_hash === requestHash,
    409,
    'This request key was already used with different employee account details.'
  );
  return entryResponse(db, existing.id);
}
async function insertEntry(
  db,
  {
    employee,
    monthId = null,
    kind,
    amount,
    recovery = 0,
    salaryDelta = 0,
    advanceDelta = 0,
    method: paymentMethod = null,
    paidOn,
    reference = '',
    notes = '',
    actorId,
    key,
    requestHash,
    reversalOf = null,
  }
) {
  return (
    await db.query(
      `INSERT INTO employee_ledger(employee_id,employee_name,salary_month_id,kind,amount_cents,advance_recovery_cents,salary_delta_cents,advance_delta_cents,method,paid_on,reference,notes,actor_id,idempotency_key,request_hash,reversal_of) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [
        employee.id,
        employee.name,
        monthId,
        kind,
        amount,
        recovery,
        salaryDelta,
        advanceDelta,
        paymentMethod,
        paidOn,
        reference,
        notes,
        actorId,
        key,
        requestHash,
        reversalOf,
      ]
    )
  ).rows[0];
}
async function recordEmployeeCash(db, entry, originalKind) {
  if (
    entry.method !== 'cash' ||
    entry.amount_cents === 0 ||
    entry.kind === 'salary_accrual'
  )
    return;
  const kind = originalKind || entry.kind;
  let amount =
    kind === 'advance_repayment' ? entry.amount_cents : -entry.amount_cents;
  if (entry.kind === 'reversal') amount = -amount;
  const shift = (
    await db.query(
      "SELECT id FROM cash_shifts WHERE user_id=$1 AND status='open' FOR UPDATE",
      [entry.actor_id]
    )
  ).rows[0];
  const label = {
    salary_payment: 'Salary payment',
    advance: 'Employee advance',
    advance_repayment: 'Advance repayment',
  }[kind];
  await db.query(
    `INSERT INTO cash_entries(shift_id,actor_id,kind,amount_cents,reason,employee_entry_id) VALUES($1,$2,$3,$4,$5,$6)`,
    [
      shift?.id || null,
      entry.actor_id,
      amount > 0 ? 'manual_in' : 'manual_out',
      amount,
      `${entry.kind === 'reversal' ? 'Correction of ' : ''}${label} · ${entry.employee_name}${entry.notes ? ' · ' + entry.notes : ''}`,
      entry.id,
    ]
  );
}
function requestedMonth(value) {
  const month = parse(monthSchema, value ?? indiaDay().slice(0, 7));
  assert(
    month <= indiaDay().slice(0, 7),
    400,
    'Salary months cannot be in the future.'
  );
  return month;
}
export function assertPaymentDay(
  value,
  month,
  paymentMethod,
  today = indiaDay()
) {
  assert(value <= today, 400, 'Payment dates cannot be in the future.');
  if (paymentMethod === 'cash')
    assert(
      value === today,
      400,
      'Cash entries must use today’s India date because they affect the current drawer.'
    );
  if (month)
    assert(
      value >= `${month}-01`,
      400,
      'Salary payments cannot predate their salary month. Record an advance instead.'
    );
}
export function payrollPage(value, fallback, maximum) {
  if (value === undefined) return fallback;
  assert(
    typeof value === 'string' && /^[1-9]\d*$/.test(value),
    400,
    'Pagination values must be positive whole numbers.'
  );
  const number = Number(value);
  assert(
    Number.isSafeInteger(number) && number <= maximum,
    400,
    'Pagination value is outside the supported range.'
  );
  return number;
}
async function linkedUser(db, userId) {
  if (userId)
    assert(
      (await db.query('SELECT id FROM users WHERE id=$1 FOR SHARE', [userId]))
        .rowCount,
      404,
      'Linked login account not found.'
    );
}
async function readSnapshot(fn) {
  return transaction(async (db) => {
    await db.query(
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
    );
    return fn(db);
  });
}

payrollRouter.get('/employees', async (req, res) => {
  const month = requestedMonth(req.query.month);
  const result = await readSnapshot(async (db) => {
    const items = (
      await db.query(`${employeeSelect} ORDER BY e.active DESC,e.name,e.id`)
    ).rows;
    const months = (
      await db.query(
        `${monthSelect} WHERE m.month=$1::date AND m.voided_at IS NULL`,
        [`${month}-01`]
      )
    ).rows;
    const byEmployee = new Map(months.map((row) => [row.employeeId, row]));
    return {
      month,
      items: items.map((row) => ({
        ...row,
        salaryMonth: byEmployee.get(row.id) || null,
      })),
    };
  });
  res.json(result);
});
payrollRouter.post('/employees', async (req, res) => {
  const value = parse(payrollSchemas.createEmployee, req.body),
    requestHash = hash(value);
  const result = await transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `employee-create:${req.user.id}:${value.idempotencyKey}`,
    ]);
    const prior = (
      await db.query(
        'SELECT id,creation_hash FROM employees WHERE created_by=$1 AND creation_key=$2',
        [req.user.id, value.idempotencyKey]
      )
    ).rows[0];
    if (prior) {
      assert(
        prior.creation_hash === requestHash,
        409,
        'This request key was already used for another employee profile.'
      );
      return { data: await getEmployee(db, prior.id), replay: true };
    }
    await linkedUser(db, value.linkedUserId);
    const start =
      value.attendanceStartOn === undefined
        ? indiaDay()
        : value.attendanceStartOn;
    const end =
      value.attendanceEndOn || (!value.active && start ? indiaDay() : null);
    assert(
      !end || (start && end >= start),
      400,
      'Last working day must be on or after the attendance start date.'
    );
    const row = (
      await db.query(
        'INSERT INTO employees(linked_user_id,name,phone,job_title,notes,monthly_salary_cents,active,created_by,creation_key,creation_hash,attendance_start_on,attendance_end_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id',
        [
          value.linkedUserId,
          value.name,
          value.phone,
          value.jobTitle,
          value.notes,
          value.monthlySalaryCents,
          value.active,
          req.user.id,
          value.idempotencyKey,
          requestHash,
          start,
          end,
        ]
      )
    ).rows[0];
    await audit(db, req.user.id, 'employee.created', 'employee', row.id);
    return { data: await getEmployee(db, row.id), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.data);
});
payrollRouter.put('/employees/:id', async (req, res) => {
  const employeeId = parse(id, req.params.id),
    value = parse(payrollSchemas.updateEmployee, req.body);
  res.json(
    await transaction(async (db) => {
      const employee = await lockEmployee(db, employeeId);
      assert(
        employee.revision === value.revision,
        409,
        'This employee profile changed. Refresh before saving again.'
      );
      await linkedUser(db, value.linkedUserId);
      const profile = await getEmployee(db, employeeId);
      const start =
        value.attendanceStartOn === undefined
          ? profile.attendanceStartOn
          : value.attendanceStartOn;
      let end =
        value.attendanceEndOn === undefined
          ? profile.attendanceEndOn
          : value.attendanceEndOn;
      if (employee.active && !value.active && start && !end) end = indiaDay();
      if (
        start !== profile.attendanceStartOn ||
        end !== profile.attendanceEndOn
      )
        await validateAttendancePeriod(db, employeeId, start, end);
      await db.query(
        'UPDATE employees SET linked_user_id=$1,name=$2,phone=$3,job_title=$4,notes=$5,monthly_salary_cents=$6,active=$7,attendance_start_on=$9,attendance_end_on=$10,revision=revision+1,updated_at=now() WHERE id=$8',
        [
          value.linkedUserId,
          value.name,
          value.phone,
          value.jobTitle,
          value.notes,
          value.monthlySalaryCents,
          value.active,
          employeeId,
          start,
          end,
        ]
      );
      await audit(db, req.user.id, 'employee.updated', 'employee', employeeId);
      return getEmployee(db, employeeId);
    })
  );
});
payrollRouter.get('/salary-months', async (req, res) => {
  const month = requestedMonth(req.query.month);
  const items = (
    await pool.query(
      `${monthSelect} WHERE m.month=$1::date ORDER BY m.employee_name,m.created_at DESC`,
      [`${month}-01`]
    )
  ).rows;
  const summary = {
    netSalaryCents: 0,
    paidCents: 0,
    advanceRecoveredCents: 0,
    dueCents: 0,
  };
  for (const item of items)
    if (!item.voidedAt)
      for (const key of Object.keys(summary)) summary[key] += item[key];
  res.json({ month, items, summary });
});
payrollRouter.post('/employees/:id/salary-months', async (req, res) => {
  const employeeId = parse(id, req.params.id),
    value = parse(payrollSchemas.month, req.body),
    requestHash = hash({ action: 'salary_accrual', employeeId, ...value });
  requestedMonth(value.month);
  const result = await transaction(async (db) => {
    const employee = await lockEmployee(db, employeeId);
    const prior = await replayEntry(
      db,
      req.user.id,
      value.idempotencyKey,
      requestHash
    );
    if (prior) return { data: prior, replay: true };
    const profile = (
      await db.query(`${attendanceEmployeeSelect} WHERE id=$1`, [employeeId])
    ).rows[0];
    const attendance = await readAttendance(db, profile, value.month);
    assert(
      employee.active || (attendance.enabled && attendance.eligibleDays > 0),
      409,
      'Inactive employees can only receive salary for their recorded employment period.'
    );
    if (attendance.enabled) {
      assert(
        attendance.canPost,
        409,
        'This attendance month is still in progress. Post salary after the month ends, or record an advance now.'
      );
    }
    if (attendance.enabled || value.attendanceVersion)
      assert(
        value.attendanceVersion === attendance.version,
        409,
        'Salary or attendance changed. Refresh the attendance preview before posting salary.'
      );
    const attendanceDeduction = attendance.enabled
      ? attendance.attendanceDeductionCents
      : 0;
    const totalDeduction = value.deductionCents + attendanceDeduction;
    const net = salaryNetCents(
      employee.monthly_salary_cents,
      value.allowanceCents,
      totalDeduction
    );
    const {
      employee: ignoredEmployee,
      locked,
      salaryMonthId,
      postedSnapshot,
      today,
      ...attendanceSnapshot
    } = attendance;
    assert(
      !(
        await db.query(
          'SELECT id FROM salary_months WHERE employee_id=$1 AND month=$2::date AND voided_at IS NULL',
          [employeeId, `${value.month}-01`]
        )
      ).rowCount,
      409,
      'Salary is already posted for this employee and month.'
    );
    const month = (
      await db.query(
        'INSERT INTO salary_months(employee_id,employee_name,month,base_salary_cents,allowance_cents,deduction_cents,net_salary_cents,notes,created_by,attendance_deduction_cents,attendance_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
        [
          employeeId,
          employee.name,
          `${value.month}-01`,
          employee.monthly_salary_cents,
          value.allowanceCents,
          totalDeduction,
          net,
          value.notes,
          req.user.id,
          attendanceDeduction,
          attendance.enabled ? JSON.stringify(attendanceSnapshot) : null,
        ]
      )
    ).rows[0];
    const entry = await insertEntry(db, {
      employee,
      monthId: month.id,
      kind: 'salary_accrual',
      amount: net,
      salaryDelta: net,
      paidOn: indiaDay(),
      notes: value.notes,
      actorId: req.user.id,
      key: value.idempotencyKey,
      requestHash,
    });
    if (net > 0)
      await db.query(
        "INSERT INTO expenses(incurred_on,category,description,payee,method,amount_cents,idempotency_key,request_hash,created_by,salary_month_id) VALUES(($1::date+interval '1 month'-interval '1 day')::date,'Salary',$2,$3,'accrual',$4,$5,$6,$7,$8)",
        [
          `${value.month}-01`,
          `Salary accrued for ${value.month}`,
          employee.name,
          net,
          randomUUID(),
          requestHash,
          req.user.id,
          month.id,
        ]
      );
    await audit(
      db,
      req.user.id,
      'salary_month.posted',
      'salary_month',
      month.id
    );
    return { data: await entryResponse(db, entry.id), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.data);
});
payrollRouter.post('/salary-months/:id/payments', async (req, res) => {
  const monthId = parse(id, req.params.id),
    value = parse(payrollSchemas.payment, req.body),
    requestHash = hash({ action: 'salary_payment', monthId, ...value });
  assertPaymentDay(value.paidOn);
  const result = await transaction(async (db) => {
    const lookup = (
      await db.query('SELECT employee_id FROM salary_months WHERE id=$1', [
        monthId,
      ])
    ).rows[0];
    assert(lookup, 404, 'Salary month not found.');
    const employee = await lockEmployee(db, lookup.employee_id);
    const prior = await replayEntry(
      db,
      req.user.id,
      value.idempotencyKey,
      requestHash
    );
    if (prior) return { data: prior, replay: true };
    const month = await getMonth(db, monthId);
    assert(!month.voidedAt, 409, 'This salary month was voided.');
    assertPaymentDay(value.paidOn, month.month, value.method);
    const summary = await getEmployee(db, employee.id);
    assertPayrollSettlement(
      month.dueCents,
      summary.advanceBalanceCents,
      value.amountCents,
      value.advanceRecoveryCents
    );
    const entry = await insertEntry(db, {
      employee,
      monthId,
      kind: 'salary_payment',
      amount: value.amountCents,
      recovery: value.advanceRecoveryCents,
      salaryDelta: -(value.amountCents + value.advanceRecoveryCents),
      advanceDelta: -value.advanceRecoveryCents,
      method: value.method,
      paidOn: value.paidOn,
      reference: value.reference,
      notes: value.notes,
      actorId: req.user.id,
      key: value.idempotencyKey,
      requestHash,
    });
    await recordEmployeeCash(db, entry);
    await audit(
      db,
      req.user.id,
      'salary.payment_recorded',
      'employee_ledger',
      entry.id
    );
    return { data: await entryResponse(db, entry.id), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.data);
});
for (const [path, kind] of [
  ['advances', 'advance'],
  ['advance-repayments', 'advance_repayment'],
]) {
  payrollRouter.post(`/employees/:id/${path}`, async (req, res) => {
    const employeeId = parse(id, req.params.id),
      value = parse(payrollSchemas.advance, req.body),
      requestHash = hash({ action: kind, employeeId, ...value });
    assertPaymentDay(value.paidOn);
    const result = await transaction(async (db) => {
      const employee = await lockEmployee(db, employeeId);
      const prior = await replayEntry(
        db,
        req.user.id,
        value.idempotencyKey,
        requestHash
      );
      if (prior) return { data: prior, replay: true };
      assertPaymentDay(value.paidOn, undefined, value.method);
      if (kind === 'advance')
        assert(
          employee.active,
          409,
          'Inactive employees cannot receive new advances.'
        );
      const summary = await getEmployee(db, employeeId);
      if (kind === 'advance_repayment')
        assert(
          value.amountCents <= summary.advanceBalanceCents,
          409,
          'Repayment exceeds the outstanding employee advance.'
        );
      assert(
        Number.isSafeInteger(summary.advanceBalanceCents + value.amountCents),
        409,
        'The employee advance balance is too large.'
      );
      const entry = await insertEntry(db, {
        employee,
        kind,
        amount: value.amountCents,
        advanceDelta:
          kind === 'advance' ? value.amountCents : -value.amountCents,
        method: value.method,
        paidOn: value.paidOn,
        reference: value.reference,
        notes: value.notes,
        actorId: req.user.id,
        key: value.idempotencyKey,
        requestHash,
      });
      await recordEmployeeCash(db, entry);
      await audit(
        db,
        req.user.id,
        `employee.${kind}_recorded`,
        'employee_ledger',
        entry.id
      );
      return { data: await entryResponse(db, entry.id), replay: false };
    });
    res.status(result.replay ? 200 : 201).json(result.data);
  });
}
payrollRouter.get('/employees/:id/ledger', async (req, res) => {
  const employeeId = parse(id, req.params.id);
  const page = payrollPage(req.query.page, 1, 1000000),
    pageSize = payrollPage(req.query.pageSize, 50, 100);
  res.json(
    await readSnapshot(async (db) => {
      const employee = await getEmployee(db, employeeId);
      const total = (
        await db.query(
          'SELECT count(*)::integer AS total FROM employee_ledger WHERE employee_id=$1',
          [employeeId]
        )
      ).rows[0].total;
      const items = (
        await db.query(
          `${entrySelect} WHERE l.employee_id=$1 ORDER BY l.created_at DESC,l.id DESC LIMIT $2 OFFSET $3`,
          [employeeId, pageSize, (page - 1) * pageSize]
        )
      ).rows;
      const months = (
        await db.query(
          `${monthSelect} WHERE m.employee_id=$1 ORDER BY m.month DESC,m.created_at DESC`,
          [employeeId]
        )
      ).rows;
      return {
        employee,
        summary: {
          salaryDueCents: employee.salaryDueCents,
          advanceBalanceCents: employee.advanceBalanceCents,
        },
        items,
        months,
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      };
    })
  );
});
payrollRouter.post('/employee-ledger/:id/void', async (req, res) => {
  const entryId = parse(id, req.params.id),
    value = parse(payrollSchemas.void, req.body),
    requestHash = hash({ action: 'reversal', entryId, ...value });
  const result = await transaction(async (db) => {
    const original = (
      await db.query('SELECT * FROM employee_ledger WHERE id=$1', [entryId])
    ).rows[0];
    assert(original, 404, 'Employee ledger entry not found.');
    const employee = await lockEmployee(db, original.employee_id);
    const prior = await replayEntry(
      db,
      req.user.id,
      value.idempotencyKey,
      requestHash
    );
    if (prior) return { data: prior, replay: true };
    assert(
      original.kind !== 'reversal',
      409,
      'A reversal cannot itself be voided. Post a new corrected record instead.'
    );
    assert(
      !(
        await db.query('SELECT id FROM employee_ledger WHERE reversal_of=$1', [
          entryId,
        ])
      ).rowCount,
      409,
      'This employee entry already has a reversal.'
    );
    if (original.kind !== 'salary_accrual' && original.amount_cents > 0)
      assert(
        value.confirmMoneyReversed,
        400,
        'Confirm that the money has been returned or this was a recording error before reversing it.'
      );
    const summary = await getEmployee(db, employee.id),
      month = original.salary_month_id
        ? await getMonth(db, original.salary_month_id)
        : null;
    assertPayrollReversal(summary, original, month?.dueCents || 0);
    if (original.kind === 'salary_accrual') {
      assert(
        !(
          await db.query(
            "SELECT id FROM employee_ledger p WHERE p.salary_month_id=$1 AND p.kind='salary_payment' AND NOT EXISTS(SELECT 1 FROM employee_ledger r WHERE r.reversal_of=p.id)",
            [original.salary_month_id]
          )
        ).rowCount,
        409,
        'Reverse all payments and advance recoveries before voiding this salary month.'
      );
      await db.query(
        'UPDATE salary_months SET voided_at=now(),voided_by=$1,void_reason=$2 WHERE id=$3',
        [req.user.id, value.reason, original.salary_month_id]
      );
      await db.query(
        'UPDATE expenses SET voided=true,void_reason=$1 WHERE salary_month_id=$2',
        [value.reason, original.salary_month_id]
      );
    }
    const entry = await insertEntry(db, {
      employee,
      monthId: original.salary_month_id,
      kind: 'reversal',
      amount: original.amount_cents,
      recovery: original.advance_recovery_cents,
      salaryDelta: -original.salary_delta_cents,
      advanceDelta: -original.advance_delta_cents,
      method: original.method,
      paidOn: indiaDay(),
      reference: original.reference,
      notes: value.reason,
      actorId: req.user.id,
      key: value.idempotencyKey,
      requestHash,
      reversalOf: entryId,
    });
    await recordEmployeeCash(db, entry, original.kind);
    await audit(
      db,
      req.user.id,
      'employee_entry.reversed',
      'employee_ledger',
      entryId
    );
    return { data: await entryResponse(db, entry.id), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.data);
});
