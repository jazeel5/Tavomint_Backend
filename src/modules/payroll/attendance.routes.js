import { Router } from 'express';
import { z } from 'zod';
import { transaction } from '../../db/pool.js';
import { manage } from '../auth/auth.js';
import { id, parse } from '../../shared/validation.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import {
  attendanceEmployeeSelect,
  attendanceStatuses,
  attendanceReport,
  monthDays,
  indiaDay,
  readAttendance,
  validPayrollDay,
} from './attendance.js';

export const attendanceRouter = Router();
attendanceRouter.use(['/attendance', '/employees'], manage);
const querySchema = z
  .object({
    month: z
      .string()
      .regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
      .optional(),
  })
  .strict();
export const attendanceSchema = z
  .object({
    date: z.string().refine(validPayrollDay, 'Choose a valid date.'),
    status: z.enum(attendanceStatuses),
    notes: z.string().trim().max(500).default(''),
    revision: z.number().int().min(0),
  })
  .strict();
function requestedMonth(query) {
  return parse(querySchema, query).month || indiaDay().slice(0, 7);
}
async function snapshot(work) {
  return transaction(async (db) => {
    await db.query(
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'
    );
    return work(db);
  });
}

attendanceRouter.get('/attendance', async (req, res) => {
  const month = requestedMonth(req.query);
  res.json(
    await snapshot(async (db) => {
      const employees = (
        await db.query(
          `${attendanceEmployeeSelect} ORDER BY active DESC,name,id`
        )
      ).rows;
      const dates = monthDays(month);
      const entries = (
        await db.query(
          `SELECT employee_id AS "employeeId",to_char(day,'YYYY-MM-DD') AS date,status,notes,revision FROM employee_attendance WHERE day BETWEEN $1::date AND $2::date ORDER BY day`,
          [dates[0], dates.at(-1)]
        )
      ).rows;
      const posted = (
        await db.query(
          `SELECT id,employee_id AS "employeeId",attendance_snapshot AS snapshot FROM salary_months WHERE month=$1::date AND voided_at IS NULL`,
          [dates[0]]
        )
      ).rows;
      const postedByEmployee = new Map(
        posted.map((row) => [row.employeeId, row])
      );
      const entriesByEmployee = new Map();
      for (const entry of entries) {
        if (!entriesByEmployee.has(entry.employeeId))
          entriesByEmployee.set(entry.employeeId, []);
        entriesByEmployee.get(entry.employeeId).push(entry);
      }
      const items = [];
      for (const employee of employees) {
        const { days, ...summary } = attendanceReport(
          employee,
          month,
          entriesByEmployee.get(employee.id) || [],
          postedByEmployee.get(employee.id)
        );
        items.push({
          ...summary,
          today: days.find((day) => day.date === indiaDay()) || null,
        });
      }
      return { month, today: indiaDay(), items };
    })
  );
});
attendanceRouter.get('/employees/:id/attendance', async (req, res) => {
  const employeeId = parse(id, req.params.id),
    month = requestedMonth(req.query);
  res.json(
    await snapshot(async (db) => {
      const employee = (
        await db.query(`${attendanceEmployeeSelect} WHERE id=$1`, [employeeId])
      ).rows[0];
      assert(employee, 404, 'Employee profile not found.');
      return readAttendance(db, employee, month);
    })
  );
});
attendanceRouter.put('/employees/:id/attendance', async (req, res) => {
  const employeeId = parse(id, req.params.id),
    value = parse(attendanceSchema, req.body);
  assert(
    value.date <= indiaDay(),
    400,
    'Attendance can only be recorded for today or an earlier day.'
  );
  const month = value.date.slice(0, 7);
  res.json(
    await transaction(async (db) => {
      // The same lock protects salary posting, employment dates and overrides.
      const employee = (
        await db.query(`${attendanceEmployeeSelect} WHERE id=$1 FOR UPDATE`, [
          employeeId,
        ])
      ).rows[0];
      assert(employee, 404, 'Employee profile not found.');
      assert(
        employee.attendanceStartOn &&
          value.date >= employee.attendanceStartOn &&
          (!employee.attendanceEndOn || value.date <= employee.attendanceEndOn),
        409,
        'This date is outside the employee’s attendance period. Check their profile dates.'
      );
      const current = await readAttendance(db, employee, month);
      assert(
        !current.locked,
        409,
        'Attendance is locked because salary is posted for this month. Reverse its payments and void the salary entry before correcting attendance.'
      );
      const existing = current.days.find((day) => day.date === value.date);
      // A retry after a lost response is safe, but another edit cannot be overwritten.
      if (
        existing.revision === value.revision + 1 &&
        existing.status === value.status &&
        existing.notes === value.notes
      )
        return current;
      assert(
        existing.revision === value.revision,
        409,
        'Attendance changed on another device. Refresh before saving.'
      );
      await db.query(
        `INSERT INTO employee_attendance(employee_id,day,status,notes,updated_by) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(employee_id,day) DO UPDATE SET status=EXCLUDED.status,notes=EXCLUDED.notes,revision=employee_attendance.revision+1,updated_by=EXCLUDED.updated_by,updated_at=now()`,
        [employeeId, value.date, value.status, value.notes, req.user.id]
      );
      await db.query(
        'INSERT INTO employee_attendance_changes(employee_id,day,previous_status,status,notes,actor_id) VALUES($1,$2,$3,$4,$5,$6)',
        [
          employeeId,
          value.date,
          existing.status,
          value.status,
          value.notes,
          req.user.id,
        ]
      );
      await audit(
        db,
        req.user.id,
        'attendance.updated',
        'employee',
        employeeId
      );
      return readAttendance(db, employee, month);
    })
  );
});
