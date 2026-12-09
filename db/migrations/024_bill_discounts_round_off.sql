-- Existing bills retain their original payable amount. Restaurant rounding is
-- enabled for newly created orders and snapshotted on each order at creation.
ALTER TABLE settings ADD COLUMN round_off_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE orders
  ADD COLUMN discount_type text NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('amount','percent')),
  ADD COLUMN discount_percent_bps integer NOT NULL DEFAULT 0 CHECK (discount_percent_bps BETWEEN 0 AND 10000),
  ADD COLUMN round_off_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN round_off_cents integer NOT NULL DEFAULT 0 CHECK (round_off_cents BETWEEN -49 AND 50),
  ADD CONSTRAINT orders_discount_mode CHECK (discount_type='percent' OR discount_percent_bps=0);
-- PostgreSQL generates a table-level name for a CHECK that mentions several
-- columns. Resolve the existing equality by its column instead of guessing it.
DO $$
DECLARE legacy_check text;
BEGIN
  SELECT conname INTO STRICT legacy_check FROM pg_constraint
    WHERE conrelid='orders'::regclass AND contype='c'
      AND conkey @> ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='orders'::regclass AND attname='total_cents')]
      AND regexp_replace(pg_get_expr(conbin,conrelid),'[[:space:]()]','','g')='total_cents=subtotal_cents-discount_cents+tax_cents';
  EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I', legacy_check);
END;
$$;
ALTER TABLE orders ADD CONSTRAINT orders_total_cents_check
  CHECK (total_cents >= 0 AND total_cents::bigint = subtotal_cents::bigint - discount_cents + tax_cents + round_off_cents);
ALTER TABLE orders ADD CONSTRAINT orders_round_off_policy CHECK (
  (NOT round_off_enabled AND round_off_cents=0) OR
  (round_off_enabled AND total_cents % 100=0)
);
ALTER TABLE order_drafts
  ADD COLUMN discount_type text NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('amount','percent')),
  ADD COLUMN discount_percent_bps integer NOT NULL DEFAULT 0 CHECK (discount_percent_bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT drafts_discount_mode CHECK (
    (discount_type='amount' AND discount_percent_bps=0) OR
    (discount_type='percent' AND discount_cents=0)
  );
ALTER TABLE guest_requests
  ADD COLUMN quoted_round_off_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN quoted_round_off_cents integer NOT NULL DEFAULT 0 CHECK (quoted_round_off_cents BETWEEN -49 AND 50);
DO $$
DECLARE legacy_check text;
BEGIN
  SELECT conname INTO STRICT legacy_check FROM pg_constraint
    WHERE conrelid='guest_requests'::regclass AND contype='c'
      AND conkey @> ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='guest_requests'::regclass AND attname='quoted_total_cents')]
      AND regexp_replace(pg_get_expr(conbin,conrelid),'[[:space:]()]','','g')='quoted_total_cents=quoted_subtotal_cents+quoted_tax_cents';
  EXECUTE format('ALTER TABLE guest_requests DROP CONSTRAINT %I', legacy_check);
END;
$$;
ALTER TABLE guest_requests ADD CONSTRAINT guest_requests_quoted_total_check
  CHECK (quoted_total_cents>=0 AND quoted_total_cents::bigint=quoted_subtotal_cents::bigint+quoted_tax_cents+quoted_round_off_cents);
ALTER TABLE guest_requests ADD CONSTRAINT guest_requests_round_off_policy CHECK (
  (NOT quoted_round_off_enabled AND quoted_round_off_cents=0) OR
  (quoted_round_off_enabled AND quoted_total_cents % 100=0)
);
