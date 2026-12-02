import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:1/unused';
const {
  payrollSchemas,
  salaryNetCents,
  assertPayrollSettlement,
  assertPayrollReversal,
  validPayrollDay,
  indiaDay,
  assertPaymentDay,
  payrollPage,
} = await import('../src/modules/payroll/payroll.routes.js');
const key = 'f91e168b-e309-4818-b35e-7023f3a848fc';

test('cash entries use today’s drawer date while noncash records can be backdated within their salary month', () => {
  assert.doesNotThrow(() =>
    assertPaymentDay('2026-11-22', '2026-11', 'cash', '2026-11-22')
  );
  assert.doesNotThrow(() =>
    assertPaymentDay('2026-11-03', '2026-11', 'bank', '2026-11-22')
  );
  assert.throws(
    () => assertPaymentDay('2026-11-21', '2026-11', 'cash', '2026-11-22'),
    /current drawer/
  );
  assert.throws(
    () => assertPaymentDay('2026-10-31', '2026-11', 'bank', '2026-11-22'),
    /predate/
  );
  assert.throws(
    () => assertPaymentDay('2026-11-23', '2026-11', 'bank', '2026-11-22'),
    /future/
  );
});

test('ledger pagination rejects array, blank and exponential query values', () => {
  assert.equal(payrollPage(undefined, 50, 100), 50);
  assert.equal(payrollPage('12', 50, 100), 12);
  for (const value of [
    '',
    ['1', '2'],
    '1e2',
    '1.0',
    '0',
    '-1',
    '101',
    '9007199254740992',
  ])
    assert.throws(() => payrollPage(value, 50, 100));
});

test('monthly salary snapshots preserve allowances and deductions without floating point amounts', () => {
  assert.equal(salaryNetCents(100000, 10000, 5000), 105000);
  assert.equal(salaryNetCents(100000, 0, 100000), 0);
  assert.equal(salaryNetCents(0, 10000, 0), 10000);
  for (const input of [
    [0, 0, 0],
    [100, 0, 101],
    [2147483647, 1, 0],
    [100.5, 0, 0],
    [-1, 0, 0],
    [NaN, 0, 0],
  ])
    assert.throws(() => salaryNetCents(...input));
});
test('partial salary settlements cap both salary due and separate advance recovery', () => {
  assert.doesNotThrow(() =>
    assertPayrollSettlement(100000, 20000, 40000, 10000)
  );
  assert.doesNotThrow(() => assertPayrollSettlement(20000, 20000, 0, 20000));
  assert.throws(
    () => assertPayrollSettlement(10000, 20000, 5000, 6000),
    /unpaid salary/
  );
  assert.throws(
    () => assertPayrollSettlement(50000, 10000, 10000, 10001),
    /outstanding employee advance/
  );
  assert.throws(() => assertPayrollSettlement(50000, 10000, 0, 0), /positive/);
  assert.throws(
    () => assertPayrollSettlement(50000, 10000, 0.5, 0),
    /integer paise/
  );
});
test('salary and advance corrections cannot leave a negative balance', () => {
  const summary = { salaryDueCents: 10000, advanceBalanceCents: 5000 };
  assert.throws(
    () =>
      assertPayrollReversal(
        summary,
        {
          salary_delta_cents: 0,
          advance_delta_cents: 6000,
          salary_month_id: null,
        },
        0
      ),
    /already been recovered/
  );
  assert.throws(
    () =>
      assertPayrollReversal(
        summary,
        {
          salary_delta_cents: 6000,
          advance_delta_cents: 0,
          salary_month_id: key,
        },
        5000
      ),
    /month would become overpaid/
  );
  assert.doesNotThrow(() =>
    assertPayrollReversal(
      summary,
      {
        salary_delta_cents: -10000,
        advance_delta_cents: -2000,
        salary_month_id: key,
      },
      0
    )
  );
});
test('dates reject rollover days, year zero and unsupported centuries', () => {
  for (const value of [
    '2026-02-30',
    '2026-04-31',
    '0000-01-01',
    '1999-12-31',
    '2100-01-01',
    '2026-1-01',
    '2026-01-01T00:00:00Z',
  ])
    assert.equal(validPayrollDay(value), false, value);
  assert.equal(validPayrollDay('2024-02-29'), true);
  assert.equal(indiaDay(new Date('2026-11-21T20:00:00Z')), '2026-11-22');
  assert.equal(
    payrollSchemas.month.safeParse({ month: '0000-11', idempotencyKey: key })
      .success,
    false
  );
  assert.equal(
    payrollSchemas.month.safeParse({ month: '2026-13', idempotencyKey: key })
      .success,
    false
  );
});
test('profiles support employees without login credentials and enforce revision-based updates', () => {
  const value = payrollSchemas.createEmployee.parse({
    name: 'Kitchen helper',
    monthlySalaryCents: 0,
    idempotencyKey: key,
  });
  assert.equal(value.linkedUserId, null);
  assert.equal(value.active, true);
  assert.equal(
    payrollSchemas.createEmployee.safeParse({
      ...value,
      password: 'not-a-login',
    }).success,
    false
  );
  assert.equal(
    payrollSchemas.updateEmployee.safeParse({
      name: 'Helper',
      monthlySalaryCents: 10000,
    }).success,
    false
  );
  assert.equal(
    payrollSchemas.updateEmployee.safeParse({
      name: 'Helper',
      monthlySalaryCents: 10000,
      revision: 1,
    }).success,
    true
  );
});
test('financial inputs reject injected balances, zero movement and oversized combined settlement', () => {
  const payment = {
    amountCents: 100,
    method: 'bank',
    paidOn: '2026-11-01',
    idempotencyKey: key,
  };
  assert.equal(payrollSchemas.payment.safeParse(payment).success, true);
  assert.equal(
    payrollSchemas.payment.safeParse({
      ...payment,
      amountCents: 0,
      advanceRecoveryCents: 100,
    }).success,
    true
  );
  for (const invalid of [
    { ...payment, amountCents: 0 },
    { ...payment, salaryDueCents: 999 },
    { ...payment, amountCents: 2147483647, advanceRecoveryCents: 1 },
    { ...payment, method: 'accrual' },
  ])
    assert.equal(payrollSchemas.payment.safeParse(invalid).success, false);
  assert.equal(
    payrollSchemas.advance.safeParse({ ...payment, amountCents: 0 }).success,
    false
  );
});
test('correction reasons and confirmation are explicit and retry keys are mandatory', () => {
  const value = payrollSchemas.void.parse({
    reason: 'Incorrect recorded payment',
    idempotencyKey: key,
  });
  assert.equal(value.confirmMoneyReversed, false);
  assert.equal(
    payrollSchemas.void.safeParse({ reason: 'no', idempotencyKey: key })
      .success,
    false
  );
  assert.equal(
    payrollSchemas.void.safeParse({ reason: 'Correction' }).success,
    false
  );
});
