-- Meal definitions reference existing dishes; sold dishes retain immutable offer snapshots.
ALTER TABLE menu_items ADD COLUMN meal_options jsonb NOT NULL DEFAULT '{"combo":null,"complimentary":null}'::jsonb;
ALTER TABLE order_items ADD COLUMN meal_snapshot jsonb;
ALTER TABLE order_items ADD COLUMN is_complimentary boolean NOT NULL DEFAULT false;
ALTER TABLE order_items ADD CONSTRAINT complimentary_is_free CHECK (NOT is_complimentary OR unit_price_cents=0);
CREATE INDEX order_items_meal_group ON order_items ((meal_snapshot->>'id')) WHERE meal_snapshot IS NOT NULL;
