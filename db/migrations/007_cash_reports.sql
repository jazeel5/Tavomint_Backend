CREATE TABLE cash_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  user_name text NOT NULL,
  opening_float_cents integer NOT NULL CHECK (opening_float_cents >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  notes text NOT NULL DEFAULT '',
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  counted_cents integer CHECK (counted_cents >= 0),
  expected_cents bigint,
  difference_cents bigint,
  closing_reason text NOT NULL DEFAULT '',
  opening_key uuid NOT NULL,
  request_hash text NOT NULL,
  UNIQUE(user_id,opening_key),
  CHECK ((status='open' AND closed_at IS NULL AND counted_cents IS NULL) OR (status='closed' AND closed_at IS NOT NULL AND counted_cents IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_cash_shift_per_user ON cash_shifts(user_id) WHERE status='open';
CREATE TABLE cash_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id uuid REFERENCES cash_shifts(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  order_id uuid REFERENCES orders(id),
  kind text NOT NULL CHECK (kind IN ('sale','refund','manual_in','manual_out')),
  amount_cents integer NOT NULL,
  reason text NOT NULL DEFAULT '',
  idempotency_key uuid,
  request_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(order_id,kind),
  UNIQUE(actor_id,idempotency_key),
  CHECK ((kind IN ('sale','manual_in') AND amount_cents>0) OR (kind IN ('refund','manual_out') AND amount_cents<0))
);
CREATE INDEX cash_entries_shift ON cash_entries(shift_id,created_at);
CREATE INDEX cash_entries_created ON cash_entries(created_at);
