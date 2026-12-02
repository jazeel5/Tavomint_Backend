CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  party_size integer NOT NULL CHECK (party_size BETWEEN 1 AND 100),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at > starts_at),
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','seated','completed','cancelled','no_show')),
  notes text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reservations_schedule ON reservations(starts_at, table_id);
CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  contact_name text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  supplier_name text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ordered','received','cancelled')),
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  notes text NOT NULL DEFAULT '',
  cancellation_reason text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ordered_at timestamptz,
  received_at timestamptz
);
CREATE TABLE purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  name text NOT NULL,
  unit text NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_cost_cents integer NOT NULL CHECK (unit_cost_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  returned_quantity numeric(14,3) NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0 AND returned_quantity <= quantity),
  UNIQUE(purchase_order_id,inventory_id)
);
CREATE TABLE purchase_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  reason text NOT NULL,
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(purchase_order_id,idempotency_key)
);
CREATE TABLE purchase_return_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id uuid NOT NULL REFERENCES purchase_returns(id),
  purchase_order_item_id uuid NOT NULL REFERENCES purchase_order_items(id),
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_cost_cents integer NOT NULL CHECK (unit_cost_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  UNIQUE(return_id,purchase_order_item_id)
);
CREATE TABLE expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incurred_on date NOT NULL,
  category text NOT NULL,
  description text NOT NULL DEFAULT '',
  payee text NOT NULL DEFAULT '',
  method text NOT NULL CHECK (method IN ('cash','card','upi','bank')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  voided boolean NOT NULL DEFAULT false,
  void_reason text,
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(created_by,idempotency_key)
);
CREATE INDEX expenses_date ON expenses(incurred_on DESC);
CREATE TABLE coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('fixed','percent')),
  value integer NOT NULL CHECK (value > 0 AND (kind <> 'percent' OR value <= 10000)),
  min_subtotal_cents integer NOT NULL DEFAULT 0 CHECK (min_subtotal_cents >= 0),
  max_discount_cents integer CHECK (max_discount_cents IS NULL OR max_discount_cents > 0),
  starts_at timestamptz,
  expires_at timestamptz,
  usage_limit integer CHECK (usage_limit IS NULL OR usage_limit > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(starts_at IS NULL OR expires_at IS NULL OR expires_at > starts_at)
);
CREATE TABLE coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id uuid NOT NULL REFERENCES coupons(id),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coupon_redemptions_coupon ON coupon_redemptions(coupon_id);
