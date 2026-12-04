import { Router } from 'express';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { roles } from '../auth/auth.js';
import { assert, assertStatusTransition } from '../../shared/domain.js';
import { id, schemas, parse } from '../../shared/validation.js';
import { recordOrderAction } from '../orders/order.service.js';
import {
  getKots,
  getKotPage,
  syncOrderFromKots,
} from './kitchen.repository.js';
export const kitchenRouter = Router();
kitchenRouter.get('/', async (req, res) => {
  const status = req.query.status || 'active';
  const kitchenId =
    req.query.kitchenId === undefined
      ? undefined
      : parse(id, req.query.kitchenId);
  assert(
    typeof status === 'string' &&
      ['active', 'all', 'open', 'preparing', 'ready', 'cancelled'].includes(
        status
      ),
    400,
    'Invalid kitchen ticket filter.'
  );
  if (req.query.page !== undefined || req.query.pageSize !== undefined) {
    const integer = (fallback, maximum) =>
      z
        .string()
        .regex(/^[1-9]\d*$/)
        .transform(Number)
        .pipe(z.number().int().max(maximum))
        .optional()
        .transform((value) => value ?? fallback);
    const page = integer(1, 1000000).parse(req.query.page);
    const pageSize = integer(30, 100).parse(req.query.pageSize);
    return res.json(
      await transaction(async (db) => {
        await db.query(
          'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
        );
        return getKotPage(db, { status, kitchenId, page, pageSize });
      })
    );
  }
  res.json(await getKots(pool, { status, kitchenId }));
});
kitchenRouter.patch(
  '/:id/status',
  roles('admin', 'manager', 'cashier', 'waiter', 'kitchen'),
  async (req, res) => {
    const ticketId = parse(id, req.params.id),
      v = parse(schemas.status, req.body);
    const result = await transaction(async (db) => {
      // Billing allocation and kitchen progress use the same topology lock.
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))"
      );
      const reference = (
        await db.query('SELECT order_id FROM kot_tickets WHERE id=$1', [
          ticketId,
        ])
      ).rows[0];
      assert(reference, 404, 'Kitchen ticket not found.');
      const ids = (
        await db.query(
          'SELECT DISTINCT i.order_id FROM kot_items m JOIN order_items i ON i.id=m.order_item_id WHERE m.ticket_id=$1 AND i.voided_at IS NULL',
          [ticketId]
        )
      ).rows.map((r) => r.order_id);
      const orders = (
        await db.query(
          'SELECT * FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
          [ids]
        )
      ).rows;
      assert(
        orders.some(
          (order) =>
            !['cancelled', 'merged'].includes(order.status) &&
            order.payment_status !== 'refunded' &&
            ![
              'out_for_delivery',
              'delivered',
              'collected',
              'served',
              'cancelled',
            ].includes(order.fulfillment_status)
        ),
        409,
        'All bills for this kitchen ticket are cancelled.'
      );
      const ticket = (
        await db.query('SELECT * FROM kot_tickets WHERE id=$1 FOR UPDATE', [
          ticketId,
        ])
      ).rows[0];
      assertStatusTransition(ticket.status, v.status);
      await db.query(
        'UPDATE kot_tickets SET status=$1,updated_at=now() WHERE id=$2',
        [v.status, ticketId]
      );
      for (const order of orders) {
        await syncOrderFromKots(db, order.id, req.user);
        await recordOrderAction(db, req.user, order.id, `kot.${v.status}`, {
          kotId: ticketId,
          kotNumber: Number(ticket.number),
        });
      }
      return (await getKots(db, { ticketId }))[0];
    });
    res.json(result);
  }
);
