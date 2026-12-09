CREATE TABLE access_roles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 key text NOT NULL UNIQUE,
 name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
 description text NOT NULL DEFAULT '',
 permissions text[] NOT NULL DEFAULT '{}',
 built_in boolean NOT NULL DEFAULT false,
 revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX access_roles_name_unique ON access_roles(lower(btrim(name)));
INSERT INTO access_roles(key,name,description,permissions,built_in) VALUES
('admin','Administrator','',ARRAY['orders.view','orders.history','orders.manage','orders.pay','orders.discount','orders.refund','kitchen.manage','delivery.manage','menu.view','menu.manage','menu.availability','tables.manage','customers.manage','reservations.manage','guest.manage','guest.links','addons.manage','addons.moderate','inventory.view','inventory.manage','purchases.manage','coupons.manage','reports.view','cash.manage','cash.all','expenses.manage','accounts.manage','accounts.correct','employees.manage','printing.use','printing.receipts','settings.manage']::text[],true),
('manager','Manager','',ARRAY['orders.view','orders.history','orders.manage','orders.pay','orders.discount','orders.refund','kitchen.manage','delivery.manage','menu.view','menu.manage','menu.availability','tables.manage','customers.manage','reservations.manage','guest.manage','guest.links','addons.manage','addons.moderate','inventory.view','inventory.manage','purchases.manage','coupons.manage','reports.view','cash.manage','cash.all','expenses.manage','accounts.manage','accounts.correct','employees.manage','printing.use','printing.receipts']::text[],true),
('cashier','Cashier','',ARRAY['orders.view','orders.history','orders.manage','orders.pay','orders.discount','kitchen.manage','delivery.manage','menu.view','customers.manage','reservations.manage','guest.manage','addons.manage','inventory.view','reports.view','cash.manage','accounts.manage','printing.use','printing.receipts']::text[],true),
('waiter','Waiter','',ARRAY['orders.view','orders.history','orders.manage','kitchen.manage','delivery.manage','menu.view','customers.manage','reservations.manage','guest.manage','addons.manage','printing.use']::text[],true),
('kitchen','Kitchen','',ARRAY['orders.view','kitchen.manage','menu.view','menu.availability','printing.use']::text[],true);
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_access_fk FOREIGN KEY (role) REFERENCES access_roles(key) ON UPDATE RESTRICT ON DELETE RESTRICT;
CREATE INDEX users_access_role_idx ON users(role);
