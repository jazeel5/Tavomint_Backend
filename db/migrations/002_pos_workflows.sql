ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','manager','cashier','kitchen','waiter'));
ALTER TABLE customers ADD COLUMN address text NOT NULL DEFAULT '', ADD COLUMN notes text NOT NULL DEFAULT '';
ALTER TABLE dining_tables ADD COLUMN assigned_to uuid REFERENCES users(id);
ALTER TABLE orders
  ADD COLUMN coupon_code text,
  ADD COLUMN assigned_to uuid REFERENCES users(id),
  ADD COLUMN assigned_to_name text,
  ADD COLUMN customer_phone text,
  ADD COLUMN customer_email text,
  ADD COLUMN customer_address text,
  ADD COLUMN customer_notes text;
UPDATE orders o SET customer_phone=c.phone,customer_email=c.email,customer_address=c.address,customer_notes=c.notes
  FROM customers c WHERE c.id=o.customer_id;
CREATE INDEX orders_assigned ON orders(assigned_to,created_at DESC);
CREATE INDEX orders_customer_history ON orders(customer_id,created_at DESC);
CREATE TABLE kot_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  order_id uuid NOT NULL REFERENCES orders(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','preparing','ready','cancelled')),
  table_name text,
  type text NOT NULL CHECK (type IN ('dine_in','takeaway','delivery')),
  notes text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_by_name text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kot_order ON kot_tickets(order_id,created_at);
CREATE INDEX kot_status ON kot_tickets(status,created_at);
CREATE TABLE kot_items (
  ticket_id uuid NOT NULL REFERENCES kot_tickets(id),
  order_item_id uuid NOT NULL UNIQUE REFERENCES order_items(id),
  PRIMARY KEY(ticket_id,order_item_id)
);
INSERT INTO kot_tickets(order_id,status,table_name,type,notes,created_by,created_by_name,legacy,created_at,updated_at)
  SELECT o.id,CASE WHEN o.status='completed' THEN 'ready' ELSE o.status END,o.table_name,o.type,o.notes,o.created_by,u.name,true,o.created_at,o.updated_at
  FROM orders o JOIN users u ON u.id=o.created_by;
INSERT INTO kot_items(ticket_id,order_item_id)
  SELECT k.id,i.id FROM kot_tickets k JOIN order_items i ON i.order_id=k.order_id WHERE k.legacy;
CREATE TABLE order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  actor_id uuid REFERENCES users(id),
  actor_name text NOT NULL,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_history ON order_events(order_id,created_at);
INSERT INTO order_events(order_id,actor_id,actor_name,action,details,created_at)
  SELECT o.id,a.actor_id,COALESCE(u.name,'Former staff'),a.action,
    CASE WHEN a.action='order.cancelled' THEN jsonb_build_object('reason',o.cancellation_reason)
         WHEN a.action='order.refunded' THEN jsonb_build_object('reason',o.refund_reason)
         ELSE jsonb_build_object('imported',true) END,a.created_at
  FROM audit_log a JOIN orders o ON a.entity_type='order' AND a.entity_id=o.id::text LEFT JOIN users u ON u.id=a.actor_id;
CREATE TABLE order_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL DEFAULT '',
  type text NOT NULL CHECK (type IN ('dine_in','takeaway','delivery')),
  table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  assigned_to uuid REFERENCES users(id),
  notes text NOT NULL DEFAULT '',
  discount_cents integer NOT NULL DEFAULT 0 CHECK (discount_cents>=0),
  coupon_code text,
  items jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items)='array'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held','sent')),
  sent_order_id uuid UNIQUE REFERENCES orders(id),
  created_by uuid NOT NULL REFERENCES users(id),
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(created_by,idempotency_key),
  CHECK ((status='held' AND sent_order_id IS NULL) OR (status='sent' AND sent_order_id IS NOT NULL))
);
CREATE INDEX draft_status_updated ON order_drafts(status,updated_at DESC);
CREATE TABLE order_mutations (
  order_id uuid NOT NULL REFERENCES orders(id),
  idempotency_key uuid NOT NULL,
  action text NOT NULL,
  request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(order_id,idempotency_key)
);
-- Batch membership and snapshot content cannot be rewritten by application code.
CREATE FUNCTION protect_kot_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='kot_items' THEN
    RAISE EXCEPTION 'Kitchen ticket items are immutable' USING ERRCODE='23514';
  ELSIF NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.table_name IS DISTINCT FROM OLD.table_name
     OR NEW.type IS DISTINCT FROM OLD.type OR NEW.notes IS DISTINCT FROM OLD.notes
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_by_name IS DISTINCT FROM OLD.created_by_name
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.number IS DISTINCT FROM OLD.number THEN
    RAISE EXCEPTION 'Kitchen ticket snapshot is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER kot_items_immutable BEFORE UPDATE OR DELETE ON kot_items FOR EACH ROW EXECUTE FUNCTION protect_kot_snapshot();
CREATE TRIGGER kot_snapshot_immutable BEFORE UPDATE ON kot_tickets FOR EACH ROW EXECUTE FUNCTION protect_kot_snapshot();
