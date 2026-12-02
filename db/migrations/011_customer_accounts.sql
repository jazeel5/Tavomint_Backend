ALTER TABLE payments ADD COLUMN voided boolean NOT NULL DEFAULT false;
ALTER TABLE payments DROP CONSTRAINT payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK(method IN ('cash','card','upi','bank'));

CREATE TABLE customer_credit_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  total_cents integer NOT NULL CHECK(total_cents>0),
  status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','paid','void','refunded')),
  due_on date,
  notes text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  voided_at timestamptz,
  void_reason text,
  voided_by_name text,
  refunded_at timestamptz,
  refunded_by_name text
);
CREATE INDEX customer_credit_orders_customer ON customer_credit_orders(customer_id,created_at DESC);
CREATE TABLE customer_account_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  credit_order_id uuid NOT NULL REFERENCES customer_credit_orders(id),
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(id),
  amount_cents integer NOT NULL CHECK(amount_cents>0),
  method text NOT NULL CHECK(method IN ('cash','card','upi','bank')),
  reference text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  voided_at timestamptz,
  void_reason text,
  voided_by_name text,
  UNIQUE(created_by,idempotency_key)
);
CREATE INDEX customer_account_receipts_bill ON customer_account_receipts(credit_order_id,created_at DESC);
ALTER TABLE cash_entries ADD COLUMN customer_receipt_id uuid REFERENCES customer_account_receipts(id);
CREATE UNIQUE INDEX cash_entries_customer_receipt ON cash_entries(customer_receipt_id,kind) WHERE customer_receipt_id IS NOT NULL;
ALTER TABLE cash_entries ADD CHECK(customer_receipt_id IS NULL OR (order_id IS NULL AND kind IN ('manual_in','manual_out')));

CREATE FUNCTION preserve_customer_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Customer receipts cannot be deleted'; END IF;
  IF (NEW.id,NEW.number,NEW.credit_order_id,NEW.payment_id,NEW.amount_cents,NEW.method,NEW.reference,NEW.notes,NEW.idempotency_key,NEW.request_hash,NEW.created_by,NEW.created_by_name,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.number,OLD.credit_order_id,OLD.payment_id,OLD.amount_cents,OLD.method,OLD.reference,OLD.notes,OLD.idempotency_key,OLD.request_hash,OLD.created_by,OLD.created_by_name,OLD.created_at) THEN RAISE EXCEPTION 'Original receipt details cannot be changed'; END IF;
  IF OLD.voided_at IS NOT NULL AND (NEW.voided_at,NEW.void_reason,NEW.voided_by_name) IS DISTINCT FROM (OLD.voided_at,OLD.void_reason,OLD.voided_by_name) THEN RAISE EXCEPTION 'A receipt correction cannot be changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_receipt_immutable BEFORE UPDATE OR DELETE ON customer_account_receipts FOR EACH ROW EXECUTE FUNCTION preserve_customer_receipt();
CREATE FUNCTION preserve_customer_credit_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Posted account bills cannot be deleted'; END IF;
  IF (NEW.id,NEW.order_id,NEW.customer_id,NEW.total_cents,NEW.due_on,NEW.notes,NEW.created_by,NEW.created_by_name,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.order_id,OLD.customer_id,OLD.total_cents,OLD.due_on,OLD.notes,OLD.created_by,OLD.created_by_name,OLD.created_at) THEN RAISE EXCEPTION 'Posted account bill details cannot be changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER customer_credit_order_immutable BEFORE UPDATE OR DELETE ON customer_credit_orders FOR EACH ROW EXECUTE FUNCTION preserve_customer_credit_order();
