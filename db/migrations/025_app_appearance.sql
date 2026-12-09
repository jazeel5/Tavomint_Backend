-- Website branding is independent of the logo and formatting on printed bills.
ALTER TABLE settings ADD COLUMN app_appearance jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(app_appearance) = 'object');
