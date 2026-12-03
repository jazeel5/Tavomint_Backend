-- Preserve the original single-kitchen setup while giving every new ticket a
-- permanent destination. Printer network addresses remain on the local agent.
CREATE TABLE kitchens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  printer_key text NOT NULL UNIQUE CHECK (printer_key ~ '^[a-z][a-z0-9_-]{0,39}$' AND printer_key <> 'receipt'),
  active boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT is_default OR active)
);
CREATE UNIQUE INDEX kitchens_name_unique ON kitchens(lower(btrim(name)));
CREATE UNIQUE INDEX kitchens_one_default ON kitchens(is_default) WHERE is_default;
INSERT INTO kitchens(name,printer_key,is_default) VALUES ('Main kitchen','kot',true);
CREATE FUNCTION default_kitchen_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT id FROM kitchens WHERE is_default
$$;

ALTER TABLE menu_items ADD COLUMN kitchen_id uuid REFERENCES kitchens(id) DEFAULT default_kitchen_id();
UPDATE menu_items SET kitchen_id=default_kitchen_id() WHERE kitchen_id IS NULL;
ALTER TABLE menu_items ALTER COLUMN kitchen_id SET NOT NULL;
CREATE INDEX menu_items_kitchen_active_idx ON menu_items(kitchen_id) WHERE NOT archived;

ALTER TABLE kot_tickets ADD COLUMN kitchen_id uuid REFERENCES kitchens(id) DEFAULT default_kitchen_id();
ALTER TABLE kot_tickets ADD COLUMN kitchen_name text NOT NULL DEFAULT 'Main kitchen';
ALTER TABLE kot_tickets ADD COLUMN printer_key text NOT NULL DEFAULT 'kot' CHECK (printer_key ~ '^[a-z][a-z0-9_-]{0,39}$' AND printer_key <> 'receipt');
UPDATE kot_tickets SET kitchen_id=default_kitchen_id() WHERE kitchen_id IS NULL;
ALTER TABLE kot_tickets ALTER COLUMN kitchen_id SET NOT NULL;
CREATE INDEX kot_kitchen_status_idx ON kot_tickets(kitchen_id,status,created_at DESC);

ALTER TABLE print_jobs ADD COLUMN printer_key text;
ALTER TABLE print_jobs ADD COLUMN kitchen_name text;
UPDATE print_jobs SET printer_key=CASE WHEN kind='kot' THEN 'kot' ELSE 'receipt' END,
  kitchen_name=CASE WHEN kind='kot' THEN 'Main kitchen' ELSE NULL END;
ALTER TABLE print_jobs ALTER COLUMN printer_key SET NOT NULL;
ALTER TABLE print_jobs ADD CONSTRAINT print_jobs_printer_key_check CHECK (
  printer_key ~ '^[a-z][a-z0-9_-]{0,39}$' AND
  ((kind='receipt' AND printer_key='receipt' AND kitchen_name IS NULL) OR (kind='kot' AND printer_key<>'receipt' AND kitchen_name IS NOT NULL))
);
CREATE INDEX print_jobs_destination_ready_idx ON print_jobs(printer_key,created_at,id) WHERE status='queued';
ALTER TABLE print_agents ADD COLUMN printer_keys text[] NOT NULL DEFAULT '{}';

-- Migration is deployed before API code. During that brief transition, the old
-- API omits the new destination fields. Derive them from the original ticket,
-- never from today's menu assignment or a catch-all printer fallback.
CREATE FUNCTION fill_legacy_print_destination() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  destination_key text;
  destination_name text;
BEGIN
  IF NEW.kind='receipt' THEN
    IF NEW.printer_key IS NULL THEN
      NEW.printer_key := 'receipt';
      NEW.kitchen_name := NULL;
    END IF;
  ELSE
    SELECT k.printer_key,k.kitchen_name INTO destination_key,destination_name
      FROM kot_tickets k WHERE k.id=NEW.source_id;
    IF destination_key IS NULL THEN
      RAISE EXCEPTION 'Kitchen print source does not exist' USING ERRCODE='23503';
    END IF;
    IF NEW.printer_key IS NULL THEN
      NEW.printer_key := destination_key;
      NEW.kitchen_name := destination_name;
    END IF;
    IF (NEW.printer_key,NEW.kitchen_name) IS DISTINCT FROM (destination_key,destination_name) THEN
      RAISE EXCEPTION 'Print destination must match its original kitchen ticket' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER print_jobs_legacy_destination BEFORE INSERT ON print_jobs
  FOR EACH ROW EXECUTE FUNCTION fill_legacy_print_destination();

CREATE FUNCTION preserve_kitchen_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.printer_key,NEW.is_default) IS DISTINCT FROM (OLD.printer_key,OLD.is_default) THEN
    RAISE EXCEPTION 'Kitchen printer keys and default identity are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kitchens_identity_immutable BEFORE UPDATE ON kitchens
  FOR EACH ROW EXECUTE FUNCTION preserve_kitchen_identity();
CREATE FUNCTION preserve_kot_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.kitchen_id,NEW.kitchen_name,NEW.printer_key) IS DISTINCT FROM (OLD.kitchen_id,OLD.kitchen_name,OLD.printer_key) THEN
    RAISE EXCEPTION 'Kitchen ticket destinations are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kot_destination_immutable BEFORE UPDATE ON kot_tickets
  FOR EACH ROW EXECUTE FUNCTION preserve_kot_destination();
CREATE OR REPLACE FUNCTION preserve_print_job_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.printer_key,NEW.kitchen_name,NEW.cancelled_bill_ids,NEW.purpose,NEW.source_revision,NEW.kind,NEW.source_id,NEW.source_label,NEW.request_key,NEW.request_fingerprint,NEW.paper_width,NEW.created_by,NEW.created_at,NEW.reprint_reason,NEW.retry_of)
    IS DISTINCT FROM (OLD.printer_key,OLD.kitchen_name,OLD.cancelled_bill_ids,OLD.purpose,OLD.source_revision,OLD.kind,OLD.source_id,OLD.source_label,OLD.request_key,OLD.request_fingerprint,OLD.paper_width,OLD.created_by,OLD.created_at,OLD.reprint_reason,OLD.retry_of)
    OR (NEW.html IS DISTINCT FROM OLD.html AND NOT (NEW.html='' AND OLD.status IN ('sent','failed','cancelled') AND OLD.finished_at<now()-interval '7 days')) THEN
    RAISE EXCEPTION 'Print job documents are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
