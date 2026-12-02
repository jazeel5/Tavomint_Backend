-- Match the application's live queue, history, floor, and audit queries.
-- Keep existing unique indexes: they enforce business rules, not just speed.
CREATE INDEX orders_active_recent ON orders(created_at DESC,number DESC)
  WHERE status IN ('open','preparing','ready');
CREATE INDEX orders_active_service_table ON orders((COALESCE(table_id,service_table_id)),created_at)
  WHERE status IN ('open','preparing','ready');
CREATE INDEX orders_status_history ON orders(status,created_at DESC,number DESC);
CREATE INDEX audit_log_recent ON audit_log(created_at DESC);
CREATE INDEX inventory_movements_recent ON inventory_movements(created_at DESC);
CREATE INDEX purchase_orders_recent ON purchase_orders(created_at DESC);

-- These reverse recipe/stock lookups protect inventory-unit changes. Their
-- existing composite primary keys begin with a different column.
CREATE INDEX recipes_inventory ON recipes(inventory_id);
CREATE INDEX menu_option_recipes_inventory ON menu_option_recipes(inventory_id);
CREATE INDEX order_stock_inventory ON order_stock(inventory_id);
CREATE INDEX inventory_movements_inventory ON inventory_movements(inventory_id);
CREATE INDEX purchase_order_items_inventory ON purchase_order_items(inventory_id);

-- Account disable/password change revoke sessions using this JSON field.
CREATE INDEX sessions_user ON sessions((sess->>'userId'));
