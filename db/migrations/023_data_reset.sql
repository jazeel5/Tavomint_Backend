-- Keep only a minimal reset receipt for safe retries; no deleted business records.
CREATE TABLE data_resets (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  counts jsonb NOT NULL
);
