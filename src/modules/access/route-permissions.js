import { assert } from '../../shared/domain.js';
import { hasAnyPermission } from './permissions.js';
// Explicit method/template policies: new staff routes must be classified. [] is authenticated workspace metadata only.
export const routePermissions = {
  'GET /companies': ['@admin'],
  'POST /companies': ['@admin'],
  'GET /companies/overview': ['@admin'],
  'POST /companies/:id/select': ['@admin'],
  'GET /reports/portion-sales': ['reports.view'],
  'GET /reports/portion-sales.csv': ['reports.view'],
  'PUT /appearance': ['settings.manage'],
  'GET /attendance': ['employees.manage'],
  'GET /audit': ['@admin'],
  'GET /bootstrap': [],
  'GET /cash-shifts': ['cash.manage'],
  'POST /cash-shifts': ['cash.manage'],
  'GET /cash-shifts/:id': ['cash.manage'],
  'POST /cash-shifts/:id/close': ['cash.manage'],
  'POST /cash-shifts/:id/entries': ['cash.manage'],
  'GET /cash-unassigned': ['cash.manage'],
  'GET /categories': ['menu.view'],
  'POST /categories': ['menu.manage'],
  'DELETE /categories/:id': ['menu.manage'],
  'PUT /categories/:id': ['menu.manage'],
  'GET /coupons': ['coupons.manage'],
  'POST /coupons': ['coupons.manage'],
  'DELETE /coupons/:id': ['coupons.manage'],
  'PUT /coupons/:id': ['coupons.manage'],
  'POST /coupons/preview': ['orders.manage'],
  'POST /coupons/validate': ['orders.manage'],
  'GET /customer-accounts': ['accounts.manage'],
  'GET /customer-accounts/:id': ['accounts.manage'],
  'POST /customer-accounts/:id/receipts': ['accounts.manage'],
  'POST /customer-accounts/:id/receipts/:receiptId/void': ['accounts.correct'],
  'GET /customers': ['customers.manage'],
  'POST /customers': ['customers.manage'],
  'PUT /customers/:id': ['customers.manage'],
  'GET /customers/:id/orders': ['orders.history'],
  'POST /data-reset': ['@admin'],
  'GET /data-reset/preview': ['@admin'],
  'GET /drafts': ['orders.manage'],
  'POST /drafts': ['orders.manage'],
  'DELETE /drafts/:id': ['orders.manage'],
  'GET /drafts/:id': ['orders.manage'],
  'PUT /drafts/:id': ['orders.manage'],
  'POST /drafts/:id/send': ['orders.manage'],
  'POST /employee-ledger/:id/void': ['employees.manage'],
  'GET /employees': ['employees.manage'],
  'POST /employees': ['employees.manage'],
  'PUT /employees/:id': ['employees.manage'],
  'POST /employees/:id/advance-repayments': ['employees.manage'],
  'POST /employees/:id/advances': ['employees.manage'],
  'GET /employees/:id/attendance': ['employees.manage'],
  'PUT /employees/:id/attendance': ['employees.manage'],
  'GET /employees/:id/ledger': ['employees.manage'],
  'POST /employees/:id/salary-months': ['employees.manage'],
  'GET /expenses': ['expenses.manage'],
  'POST /expenses': ['expenses.manage'],
  'POST /expenses/:id/void': ['expenses.manage'],
  'GET /feedback': ['addons.manage'],
  'POST /feedback': ['addons.manage'],
  'PATCH /feedback/:id': ['addons.moderate'],
  'GET /fulfillment/orders': ['orders.view'],
  'PATCH /fulfillment/orders/:id': ['kitchen.manage', 'delivery.manage'],
  'GET /fulfillment/staff': ['orders.view'],
  'POST /fulfillment/staff': ['employees.manage'],
  'GET /guest-links': ['guest.links'],
  'POST /guest-links': ['guest.links'],
  'POST /guest-links/:id/deactivate': ['guest.links'],
  'POST /guest-links/:id/rotate': ['guest.links'],
  'GET /guest-requests': ['guest.manage'],
  'POST /guest-requests/:id/accept': ['guest.manage'],
  'POST /guest-requests/:id/reject': ['guest.manage'],
  'POST /guest-requests/:id/resolve': ['guest.manage'],
  'GET /inventory': ['inventory.view'],
  'POST /inventory': ['inventory.manage'],
  'PUT /inventory/:id': ['inventory.manage'],
  'POST /inventory/:id/adjust': ['inventory.manage'],
  'GET /inventory/movements': ['inventory.manage'],
  'GET /kitchens': ['menu.view'],
  'POST /kitchens': ['menu.manage'],
  'PUT /kitchens/:id': ['menu.manage'],
  'GET /kots': ['kitchen.manage'],
  'PATCH /kots/:id/status': ['kitchen.manage'],
  'GET /loyalty/accounts': ['addons.manage'],
  'GET /loyalty/customers/:id': ['addons.manage'],
  'GET /menu-items': ['menu.view'],
  'POST /menu-items': ['menu.manage'],
  'DELETE /menu-items/:id': ['menu.manage'],
  'PUT /menu-items/:id': ['menu.manage'],
  'PATCH /menu-items/:id/availability': ['menu.availability'],
  'PUT /menu-items/:id/options': ['menu.manage'],
  'GET /orders': ['orders.view'],
  'POST /orders': ['orders.manage'],
  'GET /orders/:id': ['orders.view'],
  'POST /orders/:id/account': ['accounts.manage'],
  'POST /orders/:id/account/void': ['accounts.correct'],
  'GET /orders/:id/activity': ['orders.view'],
  'POST /orders/:id/amend-items': ['orders.manage'],
  'POST /orders/:id/cancel': ['orders.manage'],
  'PATCH /orders/:id/discount': ['orders.discount'],
  'GET /orders/:id/e-bill': ['printing.receipts'],
  'POST /orders/:id/items': ['orders.manage'],
  'GET /orders/:id/kots': ['kitchen.manage'],
  'POST /orders/:id/loyalty': ['orders.pay'],
  'POST /orders/:id/merge': ['orders.pay'],
  'PATCH /orders/:id/metadata': ['orders.manage'],
  'POST /orders/:id/pay': ['orders.pay'],
  'POST /orders/:id/refund': ['orders.refund'],
  'POST /orders/:id/split': ['orders.pay'],
  'PATCH /orders/:id/status': ['kitchen.manage'],
  'POST /orders/:id/transfer': ['orders.manage'],
  'GET /orders/history': ['orders.history'],
  'GET /pickup-tokens': ['orders.view'],
  'POST /pickup-tokens/:id/collect': ['delivery.manage'],
  'GET /printing/agents': ['settings.manage'],
  'POST /printing/agents': ['settings.manage'],
  'DELETE /printing/agents/:id': ['settings.manage'],
  'GET /printing/jobs': ['printing.use', 'printing.receipts'],
  'POST /printing/jobs': ['printing.use', 'printing.receipts'],
  'POST /printing/jobs/:id/cancel': ['printing.use', 'printing.receipts'],
  'POST /printing/jobs/:id/retry': ['printing.use', 'printing.receipts'],
  'POST /printing/preview': [
    'printing.use',
    'printing.receipts',
    'settings.manage',
  ],
  'GET /printing/settings': [
    'printing.use',
    'printing.receipts',
    'settings.manage',
  ],
  'PUT /printing/settings': ['settings.manage'],
  'GET /printing/status': [
    'printing.use',
    'printing.receipts',
    'settings.manage',
  ],
  'GET /purchase-orders': ['purchases.manage'],
  'POST /purchase-orders': ['purchases.manage'],
  'GET /purchase-orders/:id': ['purchases.manage'],
  'PUT /purchase-orders/:id': ['purchases.manage'],
  'POST /purchase-orders/:id/cancel': ['purchases.manage'],
  'POST /purchase-orders/:id/order': ['purchases.manage'],
  'POST /purchase-orders/:id/receive': ['purchases.manage'],
  'POST /purchase-orders/:id/returns': ['purchases.manage'],
  'GET /reports': ['reports.view'],
  'GET /reports/operations': ['cash.all'],
  'GET /reports/operations.csv': ['cash.all'],
  'GET /reports/sales-items': ['reports.view'],
  'GET /reports/sales-items.csv': ['reports.view'],
  'GET /reservations': ['reservations.manage'],
  'POST /reservations': ['reservations.manage'],
  'PUT /reservations/:id': ['reservations.manage'],
  'PATCH /reservations/:id/status': ['reservations.manage'],
  'GET /salary-months': ['employees.manage'],
  'POST /salary-months/:id/payments': ['employees.manage'],
  'GET /service-summary': [],
  'PUT /settings': ['settings.manage'],
  'GET /staff': ['@admin'],
  'POST /staff': ['@admin'],
  'PUT /staff/:id': ['@admin'],
  'GET /staff/assignable': ['orders.view'],
  'GET /suppliers': ['purchases.manage'],
  'POST /suppliers': ['purchases.manage'],
  'DELETE /suppliers/:id': ['purchases.manage'],
  'PUT /suppliers/:id': ['purchases.manage'],
  'GET /tables': ['orders.view'],
  'POST /tables': ['tables.manage'],
  'DELETE /tables/:id': ['tables.manage'],
  'PUT /tables/:id': ['tables.manage'],
  'DELETE /roles/:id': ['@admin'],
  'PUT /roles/:id': ['@admin'],
  'POST /roles': ['@admin'],
  'GET /roles': ['@admin'],
};
export function protectRoutes(groups) {
  const entries = [];
  function visit(router, prefix) {
    for (const layer of router.stack) {
      if (layer.route) {
        const path = (
          prefix + (layer.route.path === '/' ? '' : layer.route.path)
        ).replace(/\/$/, '');
        for (const method of Object.keys(layer.route.methods)) {
          const key = method.toUpperCase() + ' ' + path;
          const permissions = routePermissions[key];
          if (!permissions)
            throw new Error('Missing permission policy: ' + key);
          const pattern = path
            .split('/')
            .map((part) =>
              part.startsWith(':') ? '[^/]+' : part.replaceAll('.', '[.]')
            )
            .join('/');
          entries.push({
            method: method.toUpperCase(),
            pattern: new RegExp('^' + pattern + '/?$', 'i'),
            permissions,
          });
        }
      } else if (layer.handle?.stack) visit(layer.handle, prefix);
    }
  }
  for (const group of groups)
    visit(group.router, group.path === '/' ? '' : group.path);
  return (req, res, next) => {
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = entries.find(
      (r) => r.method === method && r.pattern.test(req.path)
    );
    if (!route)
      return res
        .status(404)
        .json({ error: { message: 'API route not found.' } });
    assert(
      route.permissions.length === 0 ||
        hasAnyPermission(req.user, route.permissions),
      403,
      'Your role does not have permission to perform this action.'
    );
    req.permissionChecked = true;
    next();
  };
}
