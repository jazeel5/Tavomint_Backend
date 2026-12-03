-- Preserve a secondary customer phone separately from the email address.
ALTER TABLE customers ADD COLUMN alternate_phone text NOT NULL DEFAULT '';
-- Order contact snapshots retain the phone supplied when the order was created.
ALTER TABLE orders ADD COLUMN customer_alternate_phone text NOT NULL DEFAULT '';
