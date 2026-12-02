import { Router } from 'express';
import { roles } from '../auth/auth.js';
import { pool } from '../../db/pool.js';
import { getServiceSummary } from './service-summary.repository.js';

export const serviceRouter = Router();
serviceRouter.get(
  '/service-summary',
  roles('admin', 'manager', 'cashier', 'waiter', 'kitchen'),
  async (req, res) => {
    res.json(
      await getServiceSummary(pool, {
        kitchenOnly: req.user.role === 'kitchen',
      })
    );
  }
);
