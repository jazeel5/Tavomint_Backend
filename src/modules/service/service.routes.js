import { hasPermission } from '../access/permissions.js';
import { Router } from 'express';
import { roles } from '../auth/auth.js';
import { pool } from '../../db/pool.js';
import { getServiceSummary } from './service-summary.repository.js';

export const serviceRouter = Router();
serviceRouter.get(
  '/service-summary',
  roles('admin', 'manager', 'cashier', 'waiter', 'kitchen'),
  async (req, res) => {
    if (!hasPermission(req.user, 'orders.view'))
      return res.json({ updatedAt: new Date().toISOString() });
    res.json(
      await getServiceSummary(pool, {
        kitchenOnly: !hasPermission(req.user, 'orders.manage'),
      })
    );
  }
);
