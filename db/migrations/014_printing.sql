-- A local restaurant agent pulls immutable jobs over HTTPS. Cloud functions
-- never open a printer connection, and uncertain deliveries never auto retry.
CREATE TABLE print_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  config jsonb NOT NULL CHECK (jsonb_typeof(config)='object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id)
);
INSERT INTO print_settings(config) VALUES ('{"logoDataUrl":null,"autoPrintKot":false,"kot":{"paperWidth":80,"fontSize":18,"showLogo":true,"showStaff":true,"showCustomer":false,"showNotes":true,"footer":""},"receipt":{"paperWidth":80,"fontSize":16,"showLogo":true,"showStaff":true,"showCustomer":true,"showNotes":true,"showAddress":true,"showPhone":true,"footer":"Thank you for dining with us."}}');

CREATE TABLE print_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  token_hash text NOT NULL UNIQUE CHECK (char_length(token_hash)=64),
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_seen_at timestamptz,
  instance_id uuid,
  instance_expires_at timestamptz
);

CREATE TABLE print_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('kot','receipt')),
  source_id uuid NOT NULL,
  source_label text NOT NULL,
  request_key uuid NOT NULL UNIQUE,
  request_fingerprint text NOT NULL,
  html text NOT NULL CHECK (octet_length(html)<=1048576),
  paper_width smallint NOT NULL CHECK (paper_width IN (58,80)),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','claimed','printing','sent','failed','uncertain','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '12 hours'),
  agent_id uuid REFERENCES print_agents(id),
  lease_token uuid,
  lease_expires_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  last_error text CHECK (char_length(last_error)<=500),
  reprint_reason text CHECK (char_length(reprint_reason)<=300),
  retry_of uuid REFERENCES print_jobs(id),
  CHECK ((agent_id IS NULL AND lease_token IS NULL) OR (agent_id IS NOT NULL AND lease_token IS NOT NULL))
);
CREATE INDEX print_jobs_ready_idx ON print_jobs(created_at,id) WHERE status='queued';
CREATE INDEX print_jobs_leases_idx ON print_jobs(lease_expires_at) WHERE status IN ('claimed','printing');
CREATE INDEX print_jobs_recent_idx ON print_jobs(created_at DESC,id DESC);
CREATE INDEX print_jobs_source_idx ON print_jobs(kind,source_id,created_at DESC);
CREATE INDEX print_jobs_agent_idx ON print_jobs(agent_id,status) WHERE status IN ('claimed','printing');
CREATE INDEX print_jobs_retention_idx ON print_jobs(finished_at) WHERE status IN ('sent','failed','cancelled') AND html<>'';

-- Prevent accidental changes to a queued bill's content after it was approved.
CREATE FUNCTION preserve_print_job_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.kind,NEW.source_id,NEW.source_label,NEW.request_key,NEW.request_fingerprint,NEW.paper_width,NEW.created_by,NEW.created_at,NEW.reprint_reason,NEW.retry_of)
    IS DISTINCT FROM (OLD.kind,OLD.source_id,OLD.source_label,OLD.request_key,OLD.request_fingerprint,OLD.paper_width,OLD.created_by,OLD.created_at,OLD.reprint_reason,OLD.retry_of)
    OR (NEW.html IS DISTINCT FROM OLD.html AND NOT (NEW.html='' AND OLD.status IN ('sent','failed','cancelled') AND OLD.finished_at<now()-interval '7 days')) THEN
    RAISE EXCEPTION 'Print job documents are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER print_jobs_document_immutable BEFORE UPDATE ON print_jobs
  FOR EACH ROW EXECUTE FUNCTION preserve_print_job_document();
