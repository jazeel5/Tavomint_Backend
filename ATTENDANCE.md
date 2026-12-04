# Attendance and monthly salary

Administrators and managers use **Accounts → Staff salaries** to add an
employee, set the monthly salary and choose **Attendance starts on**. Employees
do not need website logins. **Accounts → Attendance** shows the month, daily
statuses, earned salary and a CSV report. **Mark leave today** opens a quick
correction form. Earlier days can be changed from **View / edit days**.

- Present is automatic from the configured start date through the last working
  day, if set. Only elapsed dates in India time are marked Present.
- Half-day leave pays half a day; absence pays zero. Paid leave and weekly off
  pay a full day. Every calendar day is included in the monthly divisor.
- Earned salary = monthly salary × paid days ÷ calendar days in the month,
  rounded once to whole paise. Joining/leaving during a month prorates pay.
- Final salary = earned salary + allowance − other deduction. Attendance
  deductions are separate from manually entered deductions and advance recovery.
- Final salary can be posted at the end of the month, or after the recorded
  last working day. Use an advance for payments before then. Posting records
  an amount due and an expense; it does not transfer money to an employee.
- Posting locks attendance for that month and saves its calculation and daily
  statuses. Later rate changes do not change that salary. To correct it, reverse
  settlements, void the salary entry, edit attendance and post again.
- Making an employee inactive ends attendance today unless a last working day
  is already set. Their final salary and existing balances can still be settled.
  Reactivating a former employee does not silently clear their last working day;
  review the employment dates and intervening leave before resuming attendance.

Migration022 adds the employment dates, attendance overrides, change history,
and immutable salary calculation snapshots. Existing active employees start
tracking on the migration date; review start dates and salaries before the
first payroll. Existing posted salary amounts are preserved. Historical months
posted without attendance do not have an attendance snapshot.

Automatic Present is an accounting default, **not a clock-in record**. It is
derived on the server, so no daily scheduler, open browser or always-on PC is
required. Only manager overrides are stored as daily rows; they are revision
checked, audited, and protected by the same employee lock used for posting
salary. Missing records before the start date and future dates never become
Present. A salary preview version rejects stale posting attempts.

API routes, restricted to admin/manager:

- `GET /api/attendance?month=YYYY-MM`: monthly employee summaries.
- `GET /api/employees/:id/attendance?month=YYYY-MM`: daily report and preview.
- `PUT /api/employees/:id/attendance`: `date`, `status`, `notes`, `revision`.
- Employee create/edit accepts `attendanceStartOn` and `attendanceEndOn`.
- Salary posting requires the current `attendanceVersion` when tracking is on.

The production deployment schema gate applies the migration before releasing
the backend. Deploy the frontend after the backend reports `schema: ready`.
For local development run `npm run db:migrate` from the project root.
