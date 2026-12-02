ALTER TABLE orders
  ADD COLUMN loyalty_points_redeemed integer NOT NULL DEFAULT 0 CHECK (loyalty_points_redeemed >= 0),
  ADD COLUMN loyalty_discount_cents integer NOT NULL DEFAULT 0 CHECK (loyalty_discount_cents >= 0),
  ADD COLUMN pickup_collected_at timestamptz;

CREATE TABLE loyalty_accounts (
  customer_id uuid PRIMARY KEY REFERENCES customers(id),
  balance_points integer NOT NULL DEFAULT 0 CHECK (balance_points >= 0),
  reversal_debt_points integer NOT NULL DEFAULT 0 CHECK (reversal_debt_points >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE loyalty_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES loyalty_accounts(customer_id),
  order_id uuid NOT NULL REFERENCES orders(id),
  event text NOT NULL CHECK (event IN ('earn','redeem','earn_reversed','redeem_reversed')),
  points integer NOT NULL CHECK (points >= 0),
  balance_after integer NOT NULL CHECK (balance_after >= 0),
  reversal_debt_after integer NOT NULL CHECK (reversal_debt_after >= 0),
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(order_id,event)
);
CREATE INDEX loyalty_ledger_customer ON loyalty_ledger(customer_id,created_at DESC);

CREATE TABLE customer_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid UNIQUE REFERENCES orders(id),
  customer_id uuid REFERENCES customers(id),
  customer_name text NOT NULL DEFAULT '',
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','reviewed','resolved')),
  response_notes text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(created_by,idempotency_key)
);
CREATE INDEX customer_feedback_recent ON customer_feedback(created_at DESC);
