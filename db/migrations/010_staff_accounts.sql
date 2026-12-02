CREATE TABLE employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  linked_user_id uuid UNIQUE REFERENCES users(id),
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  job_title text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  monthly_salary_cents integer NOT NULL DEFAULT 0 CHECK (monthly_salary_cents >= 0),
  active boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by uuid REFERENCES users(id),
  creation_key uuid,
  creation_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(created_by,creation_key)
);
INSERT INTO employees(linked_user_id,name,job_title,active)
  SELECT id,name,initcap(role),active FROM users;

CREATE TABLE salary_months (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES employees(id),
  employee_name text NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month)=1 AND month >= DATE '2000-01-01' AND month < DATE '2100-01-01'),
  base_salary_cents integer NOT NULL CHECK (base_salary_cents >= 0),
  allowance_cents integer NOT NULL CHECK (allowance_cents >= 0),
  deduction_cents integer NOT NULL CHECK (deduction_cents >= 0),
  net_salary_cents integer NOT NULL CHECK (net_salary_cents >= 0),
  notes text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users(id),
  void_reason text,
  UNIQUE(id,employee_id),
  CHECK (base_salary_cents::bigint + allowance_cents BETWEEN 1 AND 2147483647),
  CHECK (net_salary_cents = base_salary_cents::bigint + allowance_cents - deduction_cents)
);
CREATE UNIQUE INDEX one_posted_salary_per_month ON salary_months(employee_id,month) WHERE voided_at IS NULL;
CREATE INDEX salary_months_month ON salary_months(month,employee_id);

CREATE TABLE employee_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES employees(id),
  employee_name text NOT NULL,
  salary_month_id uuid,
  kind text NOT NULL CHECK (kind IN ('salary_accrual','salary_payment','advance','advance_repayment','reversal')),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  advance_recovery_cents integer NOT NULL DEFAULT 0 CHECK (advance_recovery_cents >= 0),
  salary_delta_cents integer NOT NULL,
  advance_delta_cents integer NOT NULL,
  method text CHECK (method IN ('cash','card','upi','bank')),
  paid_on date NOT NULL CHECK (paid_on >= DATE '2000-01-01' AND paid_on < DATE '2100-01-01'),
  reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  actor_id uuid NOT NULL REFERENCES users(id),
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  reversal_of uuid UNIQUE REFERENCES employee_ledger(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(actor_id,idempotency_key),
  FOREIGN KEY(salary_month_id,employee_id) REFERENCES salary_months(id,employee_id),
  CHECK (amount_cents::bigint + advance_recovery_cents <= 2147483647),
  CHECK (
    (kind='salary_accrual' AND salary_month_id IS NOT NULL AND reversal_of IS NULL AND method IS NULL AND advance_recovery_cents=0 AND salary_delta_cents=amount_cents AND advance_delta_cents=0) OR
    (kind='salary_payment' AND salary_month_id IS NOT NULL AND reversal_of IS NULL AND method IS NOT NULL AND amount_cents::bigint+advance_recovery_cents>0 AND salary_delta_cents=-(amount_cents::bigint+advance_recovery_cents) AND advance_delta_cents=-advance_recovery_cents) OR
    (kind='advance' AND salary_month_id IS NULL AND reversal_of IS NULL AND method IS NOT NULL AND amount_cents>0 AND advance_recovery_cents=0 AND salary_delta_cents=0 AND advance_delta_cents=amount_cents) OR
    (kind='advance_repayment' AND salary_month_id IS NULL AND reversal_of IS NULL AND method IS NOT NULL AND amount_cents>0 AND advance_recovery_cents=0 AND salary_delta_cents=0 AND advance_delta_cents=-amount_cents) OR
    (kind='reversal' AND reversal_of IS NOT NULL)
  )
);
CREATE INDEX employee_ledger_history ON employee_ledger(employee_id,created_at DESC,id);
CREATE INDEX employee_ledger_month ON employee_ledger(salary_month_id);
CREATE UNIQUE INDEX one_accrual_per_salary_document ON employee_ledger(salary_month_id) WHERE kind='salary_accrual';

ALTER TABLE expenses DROP CONSTRAINT expenses_method_check;
ALTER TABLE expenses ADD CONSTRAINT expenses_method_check CHECK (method IN ('cash','card','upi','bank','accrual'));
ALTER TABLE expenses ADD COLUMN salary_month_id uuid UNIQUE REFERENCES salary_months(id);
ALTER TABLE cash_entries ADD COLUMN employee_entry_id uuid UNIQUE REFERENCES employee_ledger(id);
