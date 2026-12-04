import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attendanceSummary,
  monthDays,
  indiaDay,
} from '../src/modules/payroll/attendance.js';

const employee = {
  monthlySalaryCents: 3000000,
  attendanceStartOn: '2026-04-01',
  attendanceEndOn: null,
};
test('automatic attendance never marks future dates or dates outside employment Present', () => {
  const result = attendanceSummary(employee, '2026-04', [], '2026-04-04');
  assert.equal(result.present, 4);
  assert.equal(result.pending, 26);
  assert.equal(result.earnedSalaryCents, 400000);
  assert.equal(result.canPost, false);
  assert.equal(result.days[0].automatic, true);
  const before = attendanceSummary(employee, '2026-03', [], '2026-04-04');
  assert.equal(before.earnedSalaryCents, 0);
  assert.equal(before.canPost, false);
});
test('half-day and absent deductions use calendar days while paid leave and off keep full pay', () => {
  const entries = ['half_day', 'absent', 'paid_leave', 'weekly_off'].map(
    (status, i) => ({ date: `2026-04-0${i + 1}`, status, revision: 1 })
  );
  const result = attendanceSummary(employee, '2026-04', entries, '2026-05-01');
  assert.equal(result.paidDays, 28.5);
  assert.equal(result.unpaidLeaveDays, 1.5);
  assert.equal(result.attendanceDeductionCents, 150000);
  assert.equal(result.earnedSalaryCents, 2850000);
  assert.equal(result.complete, true);
});
test('joining and leaving partway through the month prorates wages and allows final payroll', () => {
  const result = attendanceSummary(
    {
      ...employee,
      attendanceStartOn: '2026-04-11',
      attendanceEndOn: '2026-04-20',
    },
    '2026-04',
    [],
    '2026-04-20'
  );
  assert.equal(result.paidDays, 10);
  assert.equal(result.earnedSalaryCents, 1000000);
  assert.equal(result.canPost, true);
});
test('leap years, integer paise rounding and the India midnight boundary remain exact', () => {
  assert.equal(monthDays('2024-02').length, 29);
  assert.equal(monthDays('2026-02').length, 28);
  assert.throws(() => monthDays('2026-13'));
  assert.equal(indiaDay(new Date('2026-04-01T18:30:00Z')), '2026-04-02');
  const result = attendanceSummary(
    { ...employee, monthlySalaryCents: 100, attendanceEndOn: '2026-04-01' },
    '2026-04',
    [],
    '2026-05-01'
  );
  assert.equal(result.earnedSalaryCents, 3);
  assert.equal(result.earnedSalaryCents + result.attendanceDeductionCents, 100);
});
test('salary preview versions change after an attendance correction or rate change', () => {
  const original = attendanceSummary(employee, '2026-04', [], '2026-05-01');
  assert.notEqual(
    original.version,
    attendanceSummary(
      { ...employee, monthlySalaryCents: 4000000 },
      '2026-04',
      [],
      '2026-05-01'
    ).version
  );
  assert.notEqual(
    original.version,
    attendanceSummary(
      employee,
      '2026-04',
      [{ date: '2026-04-01', status: 'half_day', revision: 1 }],
      '2026-05-01'
    ).version
  );
  assert.equal(
    attendanceSummary(
      { ...employee, attendanceStartOn: null },
      '2026-04',
      [],
      '2026-04-01'
    ).earnedSalaryCents,
    3000000
  );
});
