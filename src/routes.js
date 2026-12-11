import { companyRouter } from './modules/companies/company.routes.js';
import { Router } from 'express';
import { accessRouter } from './modules/access/access.routes.js';
import { protectRoutes } from './modules/access/route-permissions.js';
import {
  authRouter,
  csrfProtection,
  requireAuth,
} from './modules/auth/auth.js';
import { catalogRouter } from './modules/catalog/catalog.routes.js';
import {
  appearancePublicRouter,
  appearanceRouter,
} from './modules/appearance/appearance.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { dataResetRouter } from './modules/admin/data-reset.routes.js';
import { draftsRouter } from './modules/orders/drafts.routes.js';
import { kitchenRouter } from './modules/kitchen/kitchen.routes.js';
import { operationsRouter } from './modules/operations/operations.routes.js';
import { addonsRouter } from './modules/addons/addons.routes.js';
import {
  guestPublicRouter,
  guestStaffRouter,
} from './modules/guest/guest.routes.js';
import { cashReportsRouter } from './modules/cash/cash.routes.js';
import { menuOptionsRouter } from './modules/catalog/menu-options.routes.js';
import { salesRouter } from './modules/sales/sales.routes.js';
import { attendanceRouter } from './modules/payroll/attendance.routes.js';
import { payrollRouter } from './modules/payroll/payroll.routes.js';
import { customerAccountsRouter } from './modules/customer-accounts/customer-accounts.routes.js';
import { serviceRouter } from './modules/service/service.routes.js';
import { fulfillmentRouter } from './modules/fulfillment/fulfillment.routes.js';
import { fulfillmentStaffRouter } from './modules/fulfillment/fulfillment-staff.routes.js';
import {
  printingRouter,
  printAgentRouter,
} from './modules/printing/printing.routes.js';

export const apiRouter = Router();
apiRouter.use('/guest', guestPublicRouter);
apiRouter.use('/appearance', appearancePublicRouter);
apiRouter.use('/', csrfProtection);
apiRouter.use('/auth', authRouter);
// Every staff route below this boundary requires a current, active session.
apiRouter.use(requireAuth);
export const staffRouteGroups = [
  { name: 'companies', path: '/companies', router: companyRouter },
  { name: 'roles and permissions', path: '/roles', router: accessRouter },
  {
    name: 'appearance settings',
    path: '/appearance',
    router: appearanceRouter,
  },
  { name: 'data reset', path: '/data-reset', router: dataResetRouter },
  {
    name: 'fulfillment staff',
    path: '/fulfillment/staff',
    router: fulfillmentStaffRouter,
  },
  { name: 'fulfillment', path: '/fulfillment', router: fulfillmentRouter },
  { name: 'printing', path: '/printing', router: printingRouter },
  { name: 'service', path: '/', router: serviceRouter },
  { name: 'catalog', path: '/', router: catalogRouter },
  { name: 'orders', path: '/orders', router: ordersRouter },
  { name: 'drafts', path: '/drafts', router: draftsRouter },
  { name: 'kitchen', path: '/kots', router: kitchenRouter },
  { name: 'admin', path: '/', router: adminRouter },
  { name: 'operations', path: '/', router: operationsRouter },
  { name: 'addons', path: '/', router: addonsRouter },
  { name: 'guest management', path: '/', router: guestStaffRouter },
  { name: 'cash', path: '/', router: cashReportsRouter },
  { name: 'menu options', path: '/', router: menuOptionsRouter },
  { name: 'sales', path: '/', router: salesRouter },
  { name: 'payroll', path: '/', router: payrollRouter },
  { name: 'attendance', path: '/', router: attendanceRouter },
  { name: 'customer accounts', path: '/', router: customerAccountsRouter },
];
apiRouter.use(protectRoutes(staffRouteGroups));
for (const { path, router } of staffRouteGroups) apiRouter.use(path, router);
export const publicRouteGroups = [
  {
    name: 'app appearance',
    path: '/appearance',
    router: appearancePublicRouter,
  },
  {
    name: 'print agent (bearer token)',
    path: '/print-agent',
    router: printAgentRouter,
  },
  { name: 'guest ordering', path: '/guest', router: guestPublicRouter },
  { name: 'authentication', path: '/auth', router: authRouter },
];
apiRouter.use('/', (req, res) =>
  res.status(404).json({ error: { message: 'API route not found.' } })
);
