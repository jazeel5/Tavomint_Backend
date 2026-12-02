CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','manager','cashier','kitchen')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  restaurant_name text NOT NULL,
  address text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  gst_number text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  tax_rate_bps integer NOT NULL DEFAULT 500 CHECK (tax_rate_bps BETWEEN 0 AND 10000)
);
CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  color text NOT NULL DEFAULT '#d97706'
);
CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id uuid NOT NULL REFERENCES categories(id),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_cents integer NOT NULL CHECK (price_cents BETWEEN 0 AND 10000000),
  is_veg boolean NOT NULL DEFAULT true,
  available boolean NOT NULL DEFAULT true,
  emoji text NOT NULL DEFAULT '🍽️',
  archived boolean NOT NULL DEFAULT false
);
CREATE TABLE dining_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  area text NOT NULL DEFAULT 'Main hall',
  seats integer NOT NULL CHECK (seats BETWEEN 1 AND 100)
);
CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE inventory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  unit text NOT NULL,
  quantity numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  low_stock_threshold numeric(14,3) NOT NULL DEFAULT 0 CHECK (low_stock_threshold >= 0),
  cost_cents integer NOT NULL DEFAULT 0 CHECK (cost_cents >= 0)
);
CREATE TABLE recipes (
  menu_item_id uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (menu_item_id, inventory_id)
);
CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  type text NOT NULL CHECK (type IN ('dine_in','takeaway','delivery')),
  table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  table_name text,
  customer_name text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','preparing','ready','completed','cancelled')),
  payment_status text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid','paid','refunded')),
  subtotal_cents integer NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents integer NOT NULL DEFAULT 0 CHECK (discount_cents >= 0 AND discount_cents <= subtotal_cents),
  tax_cents integer NOT NULL CHECK (tax_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents = subtotal_cents - discount_cents + tax_cents),
  tax_rate_bps integer NOT NULL CHECK (tax_rate_bps BETWEEN 0 AND 10000),
  notes text NOT NULL DEFAULT '',
  cancellation_reason text,
  refund_reason text,
  created_by uuid NOT NULL REFERENCES users(id),
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  refunded_at timestamptz,
  UNIQUE (created_by, idempotency_key)
);
CREATE UNIQUE INDEX one_active_order_per_table ON orders(table_id)
  WHERE table_id IS NOT NULL AND status IN ('open','preparing','ready');
CREATE INDEX orders_recent ON orders(created_at DESC);
CREATE INDEX orders_settled ON orders(settled_at) WHERE payment_status = 'paid';
CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id uuid NOT NULL REFERENCES menu_items(id),
  name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents = quantity * unit_price_cents),
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_items_order ON order_items(order_id);
CREATE TABLE order_stock (
  order_id uuid NOT NULL REFERENCES orders(id),
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  PRIMARY KEY(order_id,inventory_id)
);
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  method text NOT NULL CHECK (method IN ('cash','card','upi')),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_order ON payments(order_id);
CREATE TABLE inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  quantity numeric(14,3) NOT NULL,
  reason text NOT NULL,
  order_id uuid REFERENCES orders(id),
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES users(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  sid varchar PRIMARY KEY,
  sess json NOT NULL,
  expire timestamp(6) NOT NULL
);
CREATE INDEX sessions_expire ON sessions(expire);
