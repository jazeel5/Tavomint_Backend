-- A kitchen edit invalidates unstarted paper copies without changing their audit snapshots.
ALTER TABLE kot_tickets ADD COLUMN items_revision integer NOT NULL DEFAULT 0 CHECK(items_revision>=0);
ALTER TABLE orders ADD COLUMN items_revision integer NOT NULL DEFAULT 0 CHECK(items_revision>=0);
ALTER TABLE print_jobs ADD COLUMN source_revision integer NOT NULL DEFAULT 0 CHECK(source_revision>=0);
ALTER TABLE print_jobs ADD COLUMN purpose text NOT NULL DEFAULT 'normal' CHECK(purpose IN ('normal','removal'));
ALTER TABLE print_jobs ADD COLUMN cancelled_bill_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE print_jobs ADD CONSTRAINT print_removal_kind CHECK(purpose='normal' OR kind='kot');
CREATE OR REPLACE FUNCTION preserve_print_job_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.cancelled_bill_ids,NEW.purpose,NEW.source_revision,NEW.kind,NEW.source_id,NEW.source_label,NEW.request_key,NEW.request_fingerprint,NEW.paper_width,NEW.created_by,NEW.created_at,NEW.reprint_reason,NEW.retry_of)
    IS DISTINCT FROM (OLD.cancelled_bill_ids,OLD.purpose,OLD.source_revision,OLD.kind,OLD.source_id,OLD.source_label,OLD.request_key,OLD.request_fingerprint,OLD.paper_width,OLD.created_by,OLD.created_at,OLD.reprint_reason,OLD.retry_of)
    OR (NEW.html IS DISTINCT FROM OLD.html AND NOT (NEW.html='' AND OLD.status IN ('sent','failed','cancelled') AND OLD.finished_at<now()-interval '7 days')) THEN
    RAISE EXCEPTION 'Print job documents are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
