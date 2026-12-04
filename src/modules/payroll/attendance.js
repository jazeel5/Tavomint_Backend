import { createHash } from 'node:crypto';
import { assert } from '../../shared/domain.js';

export const attendanceStatuses = [
  'present',
  'half_day',
  'absent',
  'paid_leave',
  'weekly_off',
];
export function indiaDay(value = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}
export function validPayrollDay(value) {
  return (
    typeof value === 'string' &&
    /^20\d{2}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
export function monthDays(month) {
  assert(
    typeof month === 'string' && /^20\d{2}-(0[1-9]|1[0-2])$/.test(month),
    400,
    'Choose a valid month between 2000 and 2099.'
  );
  const count = new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)
  ).getUTCDate();
  return Array.from(
    { length: count },
    (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`
  );
}

// Missing daily rows mean automatic Present. Deriving them from the employment
// period works across closed browsers, sleeping PCs and serverless restarts.
// Only manager overrides need storage; future dates are never marked Present.
export function attendanceSummary(
  employee,
  month,
  entries = [],
  today = indiaDay()
) {
  const dates = monthDays(month),
    first = dates[0],
    last = dates.at(-1);
  const start = employee.attendanceStartOn,
    end = employee.attendanceEndOn;
  const enabled = !!start;
  const byDay = new Map(entries.map((row) => [row.date, row]));
  const counts = {
    present: 0,
    half_day: 0,
    absent: 0,
    paid_leave: 0,
    weekly_off: 0,
    pending: 0,
    not_employed: 0,
  };
  let paidHalfDays = 0;
  const days = dates.map((date) => {
    const entry = byDay.get(date);
    const eligible = enabled && date >= start && (!end || date <= end);
    const status = !eligible
      ? 'not_employed'
      : date > today
        ? 'pending'
        : entry?.status || 'present';
    counts[status]++;
    if (['present', 'paid_leave', 'weekly_off'].includes(status))
      paidHalfDays += 2;
    if (status === 'half_day') paidHalfDays++;
    return {
      date,
      status,
      automatic: eligible && date <= today && !entry,
      notes: entry?.notes || '',
      revision: entry?.revision || 0,
    };
  });
  const base = employee.monthlySalaryCents;
  const earnedSalaryCents = enabled
    ? Number(
        (BigInt(base) * BigInt(paidHalfDays) + BigInt(dates.length)) /
          BigInt(dates.length * 2)
      )
    : base;
  const eligibleDays = enabled
    ? dates.filter((date) => date >= start && (!end || date <= end)).length
    : 0;
  const complete =
    enabled && eligibleDays > 0 && today >= (end && end < last ? end : last);
  const version = createHash('sha256')
    .update(JSON.stringify({ month, base, start, end, days }))
    .digest('hex');
  return {
    month,
    enabled,
    startOn: start || null,
    endOn: end || null,
    calendarDays: dates.length,
    baseSalaryCents: base,
    eligibleDays,
    ...counts,
    paidDays: paidHalfDays / 2,
    unpaidLeaveDays: counts.absent + counts.half_day / 2,
    earnedSalaryCents,
    attendanceDeductionCents: enabled ? base - earnedSalaryCents : 0,
    complete,
    canPost: !enabled || complete,
    version,
    days,
    periodStart: first,
    periodEnd: last,
  };
}

export const attendanceEmployeeSelect = `SELECT id,name,active,job_title AS "jobTitle",monthly_salary_cents AS "monthlySalaryCents",to_char(attendance_start_on,'YYYY-MM-DD') AS "attendanceStartOn",to_char(attendance_end_on,'YYYY-MM-DD') AS "attendanceEndOn" FROM employees`;
export async function readAttendance(db, employee, month) {
  const dates = monthDays(month);
  const entries = (
    await db.query(
      `SELECT to_char(day,'YYYY-MM-DD') AS date,status,notes,revision FROM employee_attendance WHERE employee_id=$1 AND day BETWEEN $2::date AND $3::date ORDER BY day`,
      [employee.id, dates[0], dates.at(-1)]
    )
  ).rows;
  const posted = (
    await db.query(
      `SELECT id,attendance_snapshot AS snapshot FROM salary_months WHERE employee_id=$1 AND month=$2::date AND voided_at IS NULL`,
      [employee.id, dates[0]]
    )
  ).rows[0];
  return attendanceReport(employee, month, entries, posted);
}

export function attendanceReport(employee, month, entries, posted) {
  return {
    employee,
    ...attendanceSummary(employee, month, entries),
    locked: !!posted,
    salaryMonthId: posted?.id || null,
    postedSnapshot: posted?.snapshot || null,
  };
}

export async function validateAttendancePeriod(db, employeeId, start, end) {
  assert(
    !end || (start && end >= start),
    400,
    'Last working day must be on or after the attendance start date.'
  );
  const outside = await db.query(
    `SELECT 1 FROM employee_attendance WHERE employee_id=$1 AND ($2::date IS NULL OR day < $2::date OR day > $3::date) LIMIT 1`,
    [employeeId, start, end]
  );
  assert(
    !outside.rowCount,
    409,
    'These dates would exclude saved attendance. Keep the recorded attendance within the employment dates.'
  );
  const posted = (
    await db.query(
      `SELECT to_char(month,'YYYY-MM') AS month,attendance_snapshot AS snapshot FROM salary_months WHERE employee_id=$1 AND voided_at IS NULL`,
      [employeeId]
    )
  ).rows;
  for (const row of posted) {
    const dates = monthDays(row.month);
    const previous = row.snapshot;
    // Never enable tracking retroactively over an existing legacy salary.
    if (!previous) {
      assert(
        !start || start > dates.at(-1),
        409,
        'Attendance dates overlap a posted salary. Correct the salary record before changing these dates.'
      );
    } else {
      assert(
        dates.every(
          (date) =>
            (date >= previous.startOn &&
              (!previous.endOn || date <= previous.endOn)) ===
            (!!start && date >= start && (!end || date <= end))
        ),
        409,
        'These dates would change a posted salary period. Correct the salary record first.'
      );
    }
  }
}
