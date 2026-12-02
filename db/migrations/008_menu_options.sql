ALTER TABLE menu_items ADD COLUMN short_code varchar(24);
ALTER TABLE menu_items ADD COLUMN service_prices jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(service_prices)='object');
CREATE UNIQUE INDEX menu_items_shortcode_unique ON menu_items(lower(short_code)) WHERE short_code IS NOT NULL AND NOT archived;

CREATE TABLE menu_item_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('variant','add_on')),
  name varchar(120) NOT NULL,
  price_cents integer NOT NULL CHECK(price_cents BETWEEN 0 AND 10000000),
  available boolean NOT NULL DEFAULT true,
  service_prices jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(service_prices)='object'),
  inherit_recipe boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(kind='variant' OR NOT inherit_recipe)
);
CREATE INDEX menu_item_options_menu_idx ON menu_item_options(menu_item_id);
CREATE UNIQUE INDEX menu_item_options_name_unique ON menu_item_options(menu_item_id,kind,lower(name));
CREATE TABLE menu_option_recipes (
  option_id uuid NOT NULL REFERENCES menu_item_options(id) ON DELETE CASCADE,
  inventory_id uuid NOT NULL REFERENCES inventory(id),
  quantity numeric(14,3) NOT NULL CHECK(quantity>0),
  PRIMARY KEY(option_id,inventory_id)
);

ALTER TABLE order_items ADD COLUMN base_name text;
ALTER TABLE order_items ADD COLUMN base_price_cents integer;
ALTER TABLE order_items ADD COLUMN variant_snapshot jsonb;
ALTER TABLE order_items ADD COLUMN addons_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE order_items SET base_name=name,base_price_cents=unit_price_cents;
ALTER TABLE order_items ALTER COLUMN base_name SET NOT NULL;
ALTER TABLE order_items ALTER COLUMN base_price_cents SET NOT NULL;
ALTER TABLE order_items ADD CHECK(base_price_cents>=0);
