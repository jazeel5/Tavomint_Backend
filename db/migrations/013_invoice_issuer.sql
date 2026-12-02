-- Existing historical issuers cannot be reconstructed from today's settings.
-- Leave those rows null; clients explicitly label the legacy fallback.
ALTER TABLE orders ADD COLUMN invoice_issuer jsonb;
ALTER TABLE orders ADD COLUMN invoice_issued_at timestamptz;
ALTER TABLE orders ADD CONSTRAINT invoice_issuer_pair CHECK (
  (invoice_issuer IS NULL AND invoice_issued_at IS NULL)
  OR (invoice_issuer IS NOT NULL AND jsonb_typeof(invoice_issuer)='object' AND invoice_issued_at IS NOT NULL)
);

CREATE FUNCTION preserve_invoice_issuer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.invoice_issuer IS NOT NULL THEN
    IF (NEW.invoice_issuer,NEW.invoice_issued_at) IS DISTINCT FROM (OLD.invoice_issuer,OLD.invoice_issued_at) THEN
      RAISE EXCEPTION 'Issued invoice identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Both immediate payment and posting an approved customer-credit bill
  -- complete the order. Later collections/refunds retain this first snapshot.
  IF NEW.status='completed' AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    SELECT jsonb_build_object('restaurantName',restaurant_name,'address',address,'phone',phone,'gstNumber',gst_number,'currency',currency)
      INTO NEW.invoice_issuer FROM settings;
    NEW.invoice_issued_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_invoice_issuer BEFORE INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION preserve_invoice_issuer();
