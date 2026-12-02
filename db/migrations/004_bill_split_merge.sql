ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('open','preparing','ready','completed','cancelled','merged'));
ALTER TABLE orders
  ADD COLUMN service_table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  ADD COLUMN split_from_order_id uuid REFERENCES orders(id),
  ADD COLUMN merged_into_order_id uuid REFERENCES orders(id),
  ADD COLUMN bill_snapshot jsonb,
  ADD COLUMN tax_adjustment_cents integer NOT NULL DEFAULT 0;
CREATE INDEX orders_service_table_active ON orders(service_table_id) WHERE status IN ('open','preparing','ready');
ALTER TABLE order_items
  ADD COLUMN origin_order_id uuid REFERENCES orders(id),
  ADD COLUMN stock_recorded boolean NOT NULL DEFAULT false;
UPDATE order_items SET origin_order_id=order_id;
ALTER TABLE order_items ALTER COLUMN origin_order_id SET NOT NULL;
CREATE TABLE order_item_stock (
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  quantity numeric(14,3) NOT NULL CHECK(quantity>0),
  PRIMARY KEY(order_item_id,inventory_id)
);
-- A single historical line owns its order's complete snapshotted ingredients.
-- Multi-line recipes are deliberately not guessed from today's menu recipe.
INSERT INTO order_item_stock(order_item_id,inventory_id,quantity)
  SELECT i.id,s.inventory_id,s.quantity FROM order_items i JOIN order_stock s ON s.order_id=i.order_id
  WHERE (SELECT count(*) FROM order_items other WHERE other.order_id=i.order_id)=1;
UPDATE order_items i SET stock_recorded=true
  WHERE (SELECT count(*) FROM order_items other WHERE other.order_id=i.order_id)=1
     OR NOT EXISTS(SELECT 1 FROM order_stock s WHERE s.order_id=i.order_id);
ALTER TABLE order_mutations ADD COLUMN result jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE order_bill_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_order_id uuid NOT NULL REFERENCES orders(id),
  target_order_id uuid NOT NULL REFERENCES orders(id),
  kind text NOT NULL CHECK(kind IN ('split','merge')),
  actor_id uuid NOT NULL REFERENCES users(id),
  actor_name text NOT NULL,
  reason text NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(source_order_id<>target_order_id)
);
CREATE INDEX bill_links_source ON order_bill_links(source_order_id);
CREATE INDEX bill_links_target ON order_bill_links(target_order_id);
