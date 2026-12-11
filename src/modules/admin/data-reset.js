import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { assert } from '../../shared/domain.js';

// Explicit classification is intentional. A new table requires a reset review;
// neither CASCADE nor discovering tables to truncate is permitted here.
export const resetTables = [
  'orders',
  'order_items',
  'order_stock',
  'order_item_stock',
  'order_bill_links',
  'payments',
  'order_events',
  'order_drafts',
  'order_mutations',
  'kot_tickets',
  'kot_items',
  'kot_change_items',
  'print_jobs',
  'customers',
  'customer_credit_orders',
  'customer_account_receipts',
  'loyalty_accounts',
  'loyalty_ledger',
  'customer_feedback',
  'reservations',
  'guest_links',
  'guest_requests',
  'suppliers',
  'purchase_orders',
  'purchase_order_items',
  'purchase_returns',
  'purchase_return_items',
  'expenses',
  'coupons',
  'coupon_redemptions',
  'inventory_movements',
  'cash_shifts',
  'cash_entries',
  'salary_months',
  'employee_ledger',
  'employee_attendance',
  'employee_attendance_changes',
  'audit_log',
];
export const preservedTables = [
  'schema_migrations',
  'users',
  'access_roles',
  'employees',
  'settings',
  'print_settings',
  'print_agents',
  'kitchens',
  'categories',
  'menu_items',
  'menu_item_options',
  'recipes',
  'menu_option_recipes',
  'inventory',
  'dining_tables',
  'sessions',
  'data_resets',
];
export const resetGroups = [
  ['Orders, KOTs and saved orders', ['orders', 'kot_tickets', 'order_drafts']],
  [
    'Customers, credit accounts, loyalty and feedback',
    [
      'customers',
      'customer_credit_orders',
      'loyalty_ledger',
      'customer_feedback',
    ],
  ],
  [
    'Payments, expenses and cash records',
    ['payments', 'expenses', 'cash_shifts', 'cash_entries'],
  ],
  [
    'Salaries, staff payments and attendance history',
    [
      'salary_months',
      'employee_ledger',
      'employee_attendance',
      'employee_attendance_changes',
    ],
  ],
  [
    'Suppliers, purchases and stock movements',
    ['suppliers', 'purchase_orders', 'purchase_returns', 'inventory_movements'],
  ],
  [
    'Reservations, coupons and guest QR links',
    ['reservations', 'coupons', 'guest_links', 'guest_requests'],
  ],
  ['Print queue and print history', ['print_jobs']],
  ['Activity history', ['audit_log']],
];
export function assertResetClassification(tables) {
  const expected = [...resetTables, ...preservedTables].sort();
  assert(
    JSON.stringify([...tables].sort()) === JSON.stringify(expected),
    409,
    'The database structure has changed. Update the data-reset configuration before continuing.'
  );
}
export async function readResetCounts(db) {
  const tables = (
    await db.query(
      'SELECT tablename FROM pg_tables WHERE schemaname=current_schema()'
    )
  ).rows.map((row) => row.tablename);
  assertResetClassification(tables);
  const counts = await db.query(
    resetTables
      .map(
        (table) =>
          `SELECT '${table}' AS name,count(*)::integer AS count FROM "${table}"`
      )
      .join(' UNION ALL ')
  );
  return Object.fromEntries(counts.rows.map((row) => [row.name, row.count]));
}
export function resetFingerprint(counts, lastResetId) {
  // Authentication activity should not invalidate the preview; business changes do.
  return createHash('sha256')
    .update(
      JSON.stringify({
        lastResetId,
        counts: resetTables
          .filter((name) => name !== 'audit_log')
          .map((name) => [name, counts[name]]),
      })
    )
    .digest('hex');
}
export function signResetReview(value, secret) {
  const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(payload)
    .digest('base64url');
  return `${payload}.${signature}`;
}
export function verifyResetReview(
  token,
  secret,
  userId,
  sessionVersion,
  now = Date.now()
) {
  const [payload, signature, extra] = token.split('.');
  const expected = createHmac('sha256', secret)
    .update(payload || '')
    .digest('base64url');
  assert(
    !extra &&
      signature?.length === expected.length &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
    400,
    'Open a new deletion review before continuing.'
  );
  let value;
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    /* Invalid signed payload is still rejected. */
  }
  assert(
    value?.userId === userId &&
      value?.sessionVersion === sessionVersion &&
      value?.expiresAt > now,
    409,
    'This deletion review expired. Close it and review the current data again.'
  );
  return value;
}
