ALTER TABLE orders
  ADD COLUMN fulfillment_status text NOT NULL DEFAULT 'new' CHECK (fulfillment_status IN ('new','preparing','ready','out_for_delivery','delivered','collected','served','cancelled')),
  ADD COLUMN fulfillment_revision integer NOT NULL DEFAULT 1 CHECK (fulfillment_revision > 0),
  ADD COLUMN fulfillment_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN fulfillment_completed_at timestamptz,
  ADD COLUMN preparing_started_at timestamptz,
  ADD COLUMN ready_at timestamptz,
  ADD COLUMN delivery_employee_id uuid REFERENCES employees(id),
  ADD COLUMN delivery_employee_name text,
  ADD COLUMN delivery_assigned_at timestamptz,
  ADD COLUMN out_for_delivery_at timestamptz,
  ADD COLUMN fulfillment_imported boolean NOT NULL DEFAULT false;

-- Historical financial completion did not prove handover. Infer a terminal
-- state for older completed bills without inventing actual completion times.
-- Recent paid/account bills still stay live when their KOTs need attention.
WITH kitchen AS (
  SELECT i.order_id,count(DISTINCT k.id) FILTER(WHERE k.status='open') AS opened,
    count(DISTINCT k.id) FILTER(WHERE k.status='preparing') AS preparing,
    count(DISTINCT k.id) FILTER(WHERE k.status='ready') AS ready,
    max(k.updated_at) AS last_activity
  FROM order_items i JOIN kot_items m ON m.order_item_id=i.id
  JOIN kot_tickets k ON k.id=m.ticket_id WHERE i.voided_at IS NULL GROUP BY i.order_id
), inferred AS (
  SELECT o.id,CASE
    WHEN o.status IN ('cancelled','merged') THEN 'cancelled'
    WHEN o.pickup_collected_at IS NOT NULL THEN 'collected'
    WHEN o.payment_status='refunded' THEN 'cancelled'
    WHEN o.status='completed' AND (k.order_id IS NULL OR greatest(o.updated_at,k.last_activity)<now()-interval '24 hours')
      THEN CASE o.type WHEN 'delivery' THEN 'delivered' WHEN 'takeaway' THEN 'collected' ELSE 'served' END
    WHEN COALESCE(k.opened,0)=0 AND COALESCE(k.preparing,0)=0 AND COALESCE(k.ready,0)>0 THEN 'ready'
    WHEN COALESCE(k.preparing,0)>0 OR COALESCE(k.ready,0)>0 THEN 'preparing'
    ELSE 'new' END AS state
  FROM orders o LEFT JOIN kitchen k ON k.order_id=o.id
)
UPDATE orders o SET fulfillment_status=i.state,fulfillment_imported=true,
  fulfillment_completed_at=o.pickup_collected_at
FROM inferred i WHERE i.id=o.id;

CREATE INDEX orders_fulfillment_live ON orders(fulfillment_status,created_at DESC,id)
  WHERE fulfillment_status IN ('new','preparing','ready','out_for_delivery');
CREATE INDEX orders_delivery_history ON orders(delivery_employee_id,created_at DESC,id) WHERE type='delivery';
