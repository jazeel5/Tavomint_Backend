-- Replacement KOTs retain historical instructions without moving original food
-- lines between batches or changing billing/stock ownership.
ALTER TABLE kot_tickets ADD COLUMN change_reason text;
ALTER TABLE kot_tickets ADD COLUMN changed_by_name text;
ALTER TABLE kot_tickets ADD COLUMN changed_at timestamptz;
ALTER TABLE kot_tickets ADD CONSTRAINT kot_change_metadata CHECK (
  (change_reason IS NULL AND changed_by_name IS NULL AND changed_at IS NULL) OR
  (change_reason IS NOT NULL AND changed_by_name IS NOT NULL AND changed_at IS NOT NULL)
);
CREATE TABLE kot_change_items (
  ticket_id uuid NOT NULL REFERENCES kot_tickets(id),
  order_item_id uuid NOT NULL REFERENCES order_items(id),
  original_ticket_id uuid NOT NULL REFERENCES kot_tickets(id),
  action text NOT NULL CHECK(action IN ('remove','prepare')),
  PRIMARY KEY(ticket_id,order_item_id),
  CHECK(ticket_id<>original_ticket_id)
);
CREATE INDEX kot_change_item_dependents_idx ON kot_change_items(order_item_id,ticket_id);
CREATE INDEX kot_change_original_preparation_idx ON kot_change_items(original_ticket_id,ticket_id) WHERE action='prepare';
CREATE FUNCTION validate_kot_change_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM kot_tickets current_ticket JOIN kot_tickets original ON original.id=NEW.original_ticket_id
      JOIN kot_items member ON member.ticket_id=original.id AND member.order_item_id=NEW.order_item_id
    WHERE current_ticket.id=NEW.ticket_id AND current_ticket.change_reason IS NOT NULL
      AND current_ticket.kitchen_id=original.kitchen_id AND current_ticket.printer_key=original.printer_key
      AND original.number<current_ticket.number
  ) THEN
    RAISE EXCEPTION 'Change KOT context must reference an earlier item from its own kitchen' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kot_change_item_validate BEFORE INSERT ON kot_change_items
  FOR EACH ROW EXECUTE FUNCTION validate_kot_change_item();
CREATE FUNCTION preserve_kot_change_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Kitchen change context is immutable' USING ERRCODE='23514';
END $$;
CREATE TRIGGER kot_change_item_immutable BEFORE UPDATE OR DELETE ON kot_change_items
  FOR EACH ROW EXECUTE FUNCTION preserve_kot_change_item();
CREATE FUNCTION preserve_kot_change_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.change_reason,NEW.changed_by_name,NEW.changed_at) IS DISTINCT FROM (OLD.change_reason,OLD.changed_by_name,OLD.changed_at) THEN
    RAISE EXCEPTION 'Kitchen change metadata is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kot_change_metadata_immutable BEFORE UPDATE ON kot_tickets
  FOR EACH ROW EXECUTE FUNCTION preserve_kot_change_metadata();
