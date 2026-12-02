-- Removed lines remain attached to their original KOT and retain their prices,
-- quantities and ingredient snapshots. Financial totals use active lines only.
ALTER TABLE order_items
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN void_reason text,
  ADD COLUMN voided_by uuid REFERENCES users(id),
  ADD COLUMN voided_by_name text,
  ADD COLUMN stock_restored boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT order_item_void_metadata CHECK (
    (voided_at IS NULL AND void_reason IS NULL AND voided_by IS NULL AND voided_by_name IS NULL AND NOT stock_restored)
    OR (voided_at IS NOT NULL AND void_reason IS NOT NULL AND char_length(void_reason) BETWEEN 3 AND 500 AND voided_by IS NOT NULL AND voided_by_name IS NOT NULL)
  );
CREATE INDEX order_items_active_order ON order_items(order_id,id) WHERE voided_at IS NULL;

CREATE FUNCTION preserve_removed_order_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.voided_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Removed order lines are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_items_removed_immutable BEFORE UPDATE ON order_items
  FOR EACH ROW EXECUTE FUNCTION preserve_removed_order_item();

-- JavaScript serializes timestamptz values to millisecond precision. Every order
-- mutation must advance the value so an amendment's optimistic check stays valid
-- even for two fast requests within the same millisecond.
CREATE FUNCTION advance_order_edit_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 millisecond');
  RETURN NEW;
END $$;
CREATE TRIGGER orders_edit_timestamp BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION advance_order_edit_timestamp();

-- Capture terms for future redemptions. Older terms cannot be reconstructed from
-- today's coupon configuration, so existing redemptions intentionally remain null.
ALTER TABLE coupon_redemptions ADD COLUMN terms jsonb;
CREATE FUNCTION preserve_coupon_redemption_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT jsonb_build_object('kind',kind,'value',value,'minSubtotalCents',min_subtotal_cents,'maxDiscountCents',max_discount_cents)
      INTO NEW.terms FROM coupons WHERE id=NEW.coupon_id;
  ELSIF NEW.terms IS DISTINCT FROM OLD.terms THEN
    RAISE EXCEPTION 'Redeemed coupon terms are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER coupon_redemption_terms BEFORE INSERT OR UPDATE ON coupon_redemptions
  FOR EACH ROW EXECUTE FUNCTION preserve_coupon_redemption_terms();
