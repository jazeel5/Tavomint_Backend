-- Assign existing dishes once, then allocate new numbers from a sequence.
-- Numbers remain stable after renaming, sorting, archiving or adding dishes.
CREATE SEQUENCE menu_item_number_seq AS integer MINVALUE 1;
ALTER TABLE menu_items ADD COLUMN item_number integer;
WITH numbered AS (
  SELECT id, row_number() OVER (ORDER BY lower(name), id)::integer AS number
  FROM menu_items
)
UPDATE menu_items m SET item_number=n.number FROM numbered n WHERE n.id=m.id;
SELECT setval('menu_item_number_seq'::regclass,
  COALESCE((SELECT max(item_number) FROM menu_items), 1),
  EXISTS(SELECT 1 FROM menu_items));
ALTER TABLE menu_items ALTER COLUMN item_number SET DEFAULT nextval('menu_item_number_seq'::regclass);
ALTER TABLE menu_items ALTER COLUMN item_number SET NOT NULL;
ALTER TABLE menu_items ADD CONSTRAINT menu_items_number_positive CHECK (item_number > 0);
CREATE UNIQUE INDEX menu_items_number_unique ON menu_items(item_number);
ALTER SEQUENCE menu_item_number_seq OWNED BY menu_items.item_number;
