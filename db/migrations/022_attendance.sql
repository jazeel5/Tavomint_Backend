ALTER TABLE employees
  ADD COLUMN attendance_start_on date DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date,
  ADD COLUMN attendance_end_on date,
  ADD CONSTRAINT employee_attendance_dates CHECK (
    (attendance_start_on IS NULL AND attendance_end_on IS NULL) OR
    (attendance_start_on IS NOT NULL AND attendance_start_on >= DATE '2000-01-01' AND attendance_start_on < DATE '2100-01-01'
     AND (attendance_end_on IS NULL OR (attendance_end_on >= attendance_start_on AND attendance_end_on < DATE '2100-01-01')))
  );
-- Existing inactive profiles should not acquire a new attendance period.
UPDATE employees SET attendance_start_on=NULL WHERE NOT active;

CREATE TABLE employee_attendance (
  employee_id uuid NOT NULL REFERENCES employees(id),
  day date NOT NULL CHECK(day >= DATE '2000-01-01' AND day < DATE '2100-01-01'),
  status text NOT NULL CHECK(status IN ('present','half_day','absent','paid_leave','weekly_off')),
  notes text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
  updated_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(employee_id,day)
);
CREATE INDEX employee_attendance_day ON employee_attendance(day,employee_id);
ALTER TABLE salary_months
  ADD COLUMN attendance_deduction_cents integer NOT NULL DEFAULT 0 CHECK(attendance_deduction_cents >= 0 AND attendance_deduction_cents <= deduction_cents),
  ADD COLUMN attendance_snapshot jsonb;

CREATE TABLE employee_attendance_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES employees(id),
  day date NOT NULL,
  previous_status text NOT NULL,
  status text NOT NULL,
  notes text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employee_attendance_changes_history ON employee_attendance_changes(employee_id,day,created_at);
