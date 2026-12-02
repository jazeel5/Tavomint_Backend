CREATE TABLE guest_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('table','kiosk')),
  table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  token_hash text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE guest_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL REFERENCES guest_links(id),
  client_key uuid NOT NULL,
  request_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('order','water','waiter','bill')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','resolved')),
  table_id uuid REFERENCES dining_tables(id) ON DELETE SET NULL,
  table_name text,
  order_type text NOT NULL CHECK (order_type IN ('dine_in','takeaway')),
  guest_name text NOT NULL DEFAULT '',
  guest_phone text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  quoted_subtotal_cents integer NOT NULL DEFAULT 0 CHECK (quoted_subtotal_cents>=0),
  quoted_tax_cents integer NOT NULL DEFAULT 0 CHECK (quoted_tax_cents>=0),
  quoted_total_cents integer NOT NULL DEFAULT 0 CHECK (quoted_total_cents=quoted_subtotal_cents+quoted_tax_cents),
  order_id uuid UNIQUE REFERENCES orders(id),
  reason text NOT NULL DEFAULT '',
  handled_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(link_id,client_key)
);
CREATE INDEX guest_requests_queue ON guest_requests(status,created_at);
CREATE INDEX guest_requests_link ON guest_requests(link_id,created_at DESC);
