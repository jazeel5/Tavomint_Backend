import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { indiaDay } from '../src/modules/payroll/attendance.js';

export async function verifyAttendance({
  test,
  admin,
  BrowserSession,
  staffPassword,
  appPool,
}) {
  const restricted = [];
  for (const role of ['cashier', 'kitchen']) {
    const email = `attendance-${role}-${randomUUID().slice(0, 8)}@example.test`;
    await admin.call(
      'POST',
      '/staff',
      { name: `Attendance ${role}`, email, password: staffPassword, role },
      201
    );
    const session = new BrowserSession();
    await session.login(email, staffPassword);
    restricted.push(session);
  }
  const today = indiaDay();
  // Fixed, completed month keeps payroll assertions independent of today's date.
  const month = '2024-02';
  const profile = {
    name: 'Attendance test chef',
    monthlySalaryCents: 2900000,
    attendanceStartOn: '2024-02-01',
    attendanceEndOn: null,
    active: true,
    idempotencyKey: randomUUID(),
  };
  let employee, posted, snapshot;
  const read = () =>
    admin.call('GET', `/employees/${employee.id}/attendance?month=${month}`);
  const change = (date, status, revision = 0, expected = 200) =>
    admin.call(
      'PUT',
      `/employees/${employee.id}/attendance`,
      { date, status, revision, notes: 'Recorded by manager' },
      expected
    );
  const update = (extra) =>
    admin.call('PUT', `/employees/${employee.id}`, {
      name: employee.name,
      monthlySalaryCents: employee.monthlySalaryCents,
      attendanceStartOn: employee.attendanceStartOn,
      attendanceEndOn: employee.attendanceEndOn,
      active: employee.active,
      revision: employee.revision,
      ...extra,
    });
  await test('Attendance defaults to Present, separates future days and protects payroll data by role', async () => {
    employee = await admin.call('POST', '/employees', profile, 201);
    const initial = await read();
    assert.equal(initial.present, 29);
    assert.equal(initial.earnedSalaryCents, 2900000);
    assert.equal(initial.days[0].automatic, true);
    const thisMonth = await admin.call(
      'GET',
      `/employees/${employee.id}/attendance?month=${today.slice(0, 7)}`
    );
    assert.equal(thisMonth.present, Number(today.slice(-2)));
    assert.ok(
      thisMonth.days
        .filter((day) => day.date > today)
        .every((day) => day.status === 'pending')
    );
    for (const session of restricted) {
      await session.call('GET', '/attendance', undefined, 403);
      await session.call(
        'GET',
        `/employees/${employee.id}/attendance`,
        undefined,
        403
      );
      await session.call(
        'PUT',
        `/employees/${employee.id}/attendance`,
        { date: today, status: 'absent', revision: 0 },
        403
      );
    }
    for (const query of [
      'month=2024-13',
      'month=2024-02&month=2024-03',
      'month=wrong',
    ])
      await admin.call('GET', `/attendance?${query}`, undefined, 400);
    await change('2099-01-01', 'present', 0, 400);
    await change('2024-01-31', 'present', 0, 409);
  });
  await test('Half-day leave, absence and paid leave recalculate wages with safe concurrent attendance edits', async () => {
    snapshot = await change('2024-02-01', 'half_day');
    assert.equal(snapshot.earnedSalaryCents, 2850000);
    const replay = await change('2024-02-01', 'half_day');
    assert.equal(replay.days[0].revision, 1);
    await change('2024-02-01', 'absent', 0, 409);
    const results = await Promise.all(
      ['absent', 'paid_leave'].map((status) =>
        admin.request('PUT', `/employees/${employee.id}/attendance`, {
          date: '2024-02-02',
          status,
          revision: 0,
        })
      )
    );
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 1);
    await change('2024-02-02', 'absent', 1);
    await change('2024-02-03', 'paid_leave');
    await change('2024-02-04', 'weekly_off');
    snapshot = await read();
    assert.equal(snapshot.paidDays, 27.5);
    assert.equal(snapshot.attendanceDeductionCents, 150000);
    assert.equal(snapshot.earnedSalaryCents, 2750000);
    const all = await admin.call('GET', `/attendance?month=${month}`);
    assert.equal(
      all.items.find((r) => r.employee.id === employee.id).earnedSalaryCents,
      2750000
    );
    assert.equal(
      (
        await appPool.query(
          'SELECT count(*)::int AS count FROM employee_attendance_changes WHERE employee_id=$1',
          [employee.id]
        )
      ).rows[0].count,
      5
    );
  });
  await test('Salary posts from a reviewed attendance snapshot and locks the month without duplicate accruals', async () => {
    const body = {
      month,
      attendanceVersion: snapshot.version,
      allowanceCents: 10000,
      deductionCents: 5000,
      idempotencyKey: randomUUID(),
    };
    await change('2024-02-05', 'half_day');
    await admin.call(
      'POST',
      `/employees/${employee.id}/salary-months`,
      body,
      409
    );
    snapshot = await read();
    body.attendanceVersion = snapshot.version;
    const attempts = await Promise.all(
      [body, { ...body, idempotencyKey: randomUUID() }].map((b) =>
        admin.request('POST', `/employees/${employee.id}/salary-months`, b)
      )
    );
    assert.equal(attempts.filter((r) => r.status === 201).length, 1);
    assert.equal(attempts.filter((r) => r.status === 409).length, 1);
    const winner = attempts.findIndex((r) => r.status === 201);
    posted = attempts[winner].data;
    if (winner === 0)
      assert.equal(
        (
          await admin.call(
            'POST',
            `/employees/${employee.id}/salary-months`,
            body
          )
        ).month.id,
        posted.month.id
      );
    assert.equal(posted.month.netSalaryCents, 2705000);
    assert.equal(posted.month.attendanceDeductionCents, 200000);
    assert.equal(posted.month.deductionCents, 205000);
    assert.equal(posted.month.attendanceSnapshot.paidDays, 27);
    await change('2024-02-06', 'half_day', 0, 409);
    employee = await update({ monthlySalaryCents: 3100000 });
    const after = await read();
    assert.equal(after.postedSnapshot.earnedSalaryCents, 2700000);
    assert.equal(after.postedSnapshot.baseSalaryCents, 2900000);
    assert.equal(after.locked, true);
    await admin.call(
      'PUT',
      `/employees/${employee.id}`,
      {
        name: employee.name,
        monthlySalaryCents: employee.monthlySalaryCents,
        revision: employee.revision,
        attendanceStartOn: '2024-02-02',
      },
      409
    );
  });
  await test('Voiding an unpaid salary reopens attendance while inactive employees retain only their earned period', async () => {
    await admin.call(
      'POST',
      `/employee-ledger/${posted.entry.id}/void`,
      {
        reason: 'Correct attendance before salary payment',
        idempotencyKey: randomUUID(),
      },
      201
    );
    await change('2024-02-06', 'half_day');
    employee = await update({ attendanceEndOn: '2024-02-10', active: false });
    const final = await read();
    assert.equal(final.paidDays, 7.5);
    assert.equal(final.canPost, true);
    assert.equal(final.days[10].status, 'not_employed');
    await change('2024-02-11', 'present', 0, 409);
    const paid = await admin.call(
      'POST',
      `/employees/${employee.id}/salary-months`,
      { month, attendanceVersion: final.version, idempotencyKey: randomUUID() },
      201
    );
    assert.equal(paid.month.netSalaryCents, Math.round((3100000 * 7.5) / 29));
    assert.equal(
      (
        await admin.call('GET', `/employees/${employee.id}/ledger`)
      ).months.filter((r) => !r.voidedAt).length,
      1
    );
  });
  for (const session of restricted)
    await session.call('POST', '/auth/logout', {});
  await test('New profiles track attendance from today and cannot post an incomplete month', async () => {
    const created = await admin.call(
      'POST',
      '/employees',
      {
        name: 'New attendance employee',
        monthlySalaryCents: 1000000,
        idempotencyKey: randomUUID(),
      },
      201
    );
    assert.equal(created.attendanceStartOn, today);
    const current = await admin.call(
      'GET',
      `/employees/${created.id}/attendance`
    );
    assert.equal(current.present, 1);
    if (!current.canPost)
      await admin.call(
        'POST',
        `/employees/${created.id}/salary-months`,
        {
          month: today.slice(0, 7),
          attendanceVersion: current.version,
          idempotencyKey: randomUUID(),
        },
        409
      );
  });
}
