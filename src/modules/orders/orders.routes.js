import { Router } from 'express';
import { pool, transaction } from '../../db/pool.js';
import { operate, serve, manage, roles } from '../auth/auth.js';
import { id, schemas, parse } from '../../shared/validation.js';
import {
  assert,
  calculateBillTotals,
  orderDiscount,
  assertStatusTransition,
  assertPayments,
} from '../../shared/domain.js';
import {
  getOrder,
  getOrders,
  getOrderHistory,
  lockOrder,
  assertActive,
} from './orders.repository.js';
import { getSettings } from '../catalog/catalog.repository.js';
import { getKots, createKot } from '../kitchen/kitchen.repository.js';
import {
  createOrder,
  activeAssignment,
  customerSnapshot,
  lockTables,
  assertFreeTable,
  prepareItems,
  consumeStock,
  insertItems,
  recordOrderAction,
  requestHash,
} from './order.service.js';
import { renderEBill } from './e-bill.js';
import { getPrintSettings } from '../printing/printing.repository.js';
import { splitBill, mergeBills } from './bill.service.js';
import { cancelUnpaidOrder } from './cancellation.service.js';
import {
  assertFulfillmentEditable,
  setFulfillmentState,
  touchFulfillment,
} from '../fulfillment/fulfillment-state.js';
import { syncOrderFromKots } from '../kitchen/kitchen.repository.js';
import { amendOrderItems } from './amendment.service.js';
export const ordersRouter = Router();
ordersRouter.get('/', async (req, res) => {
  const status = req.query.status || 'active';
  assert(
    typeof status === 'string' &&
      [
        'active',
        'all',
        'open',
        'preparing',
        'ready',
        'completed',
        'cancelled',
        'merged',
      ].includes(status),
    400,
    'Invalid order status filter.'
  );
  res.json(await getOrders(pool, { status }));
});
ordersRouter.get('/history', serve, async (req, res) =>
  res.json(await getOrderHistory(pool, parse(schemas.history, req.query)))
);
ordersRouter.get('/:id', async (req, res) =>
  res.json(await getOrder(parse(id, req.params.id)))
);
ordersRouter.get('/:id/activity', async (req, res) => {
  const orderId = parse(id, req.params.id);
  await getOrder(orderId);
  res.json(
    (
      await pool.query(
        'SELECT id,action,actor_id AS "actorId",actor_name AS "actorName",details,created_at AS "createdAt" FROM order_events WHERE order_id=$1 ORDER BY created_at,id',
        [orderId]
      )
    ).rows
  );
});
ordersRouter.get('/:id/kots', async (req, res) => {
  const orderId = parse(id, req.params.id);
  await getOrder(orderId);
  res.json(await getKots(pool, { orderIds: [orderId] }));
});
ordersRouter.get('/:id/e-bill', serve, async (req, res) => {
  const order = await getOrder(parse(id, req.params.id)),
    settings = order.invoiceIssuer || (await getSettings());
  if (req.query.download === '1')
    res.set(
      'Content-Disposition',
      `attachment; filename="Tavomint-bill-${order.number}.html"`
    );
  res.set(
    'Content-Security-Policy',
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
  res.type('html').send(renderEBill(order, settings, await getPrintSettings()));
});
ordersRouter.post('/', serve, async (req, res) => {
  const v = parse(schemas.order, req.body);
  const result = await transaction((db) => createOrder(db, v, req.user));
  res.status(result.replay ? 200 : 201).json(result.order);
});
ordersRouter.patch('/:id/metadata', serve, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.metadata, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assertActive(order);
    assertFulfillmentEditable(order);
    const changes = {};
    if (v.customerId !== undefined && v.customerId !== order.customer_id)
      assert(
        !order.loyalty_points_redeemed && !order.loyalty_discount_cents,
        409,
        'The guest on a bill with redeemed loyalty points cannot be changed.'
      );
    if (v.customerId !== undefined) {
      const customer = await customerSnapshot(db, v.customerId);
      await db.query(
        'UPDATE orders SET customer_id=$1,customer_name=$2,customer_phone=$3,customer_email=$4,customer_address=$5,customer_notes=$6,customer_alternate_phone=$7 WHERE id=$8',
        [
          v.customerId,
          customer.name,
          customer.phone,
          customer.email,
          customer.address,
          customer.notes,
          customer.alternatePhone,
          orderId,
        ]
      );
      changes.customer = { from: order.customer_name, to: customer.name };
    }
    if (v.assignedTo !== undefined) {
      const assigned = await activeAssignment(db, v.assignedTo);
      await db.query(
        'UPDATE orders SET assigned_to=$1,assigned_to_name=$2 WHERE id=$3',
        [assigned?.id || null, assigned?.name || null, orderId]
      );
      changes.assignment = {
        from: order.assigned_to_name,
        to: assigned?.name || null,
      };
    }
    if (v.notes !== undefined) {
      await db.query('UPDATE orders SET notes=$1 WHERE id=$2', [
        v.notes,
        orderId,
      ]);
      changes.notes = { from: order.notes, to: v.notes };
    }
    await touchFulfillment(db, orderId);
    await recordOrderAction(
      db,
      req.user,
      orderId,
      'order.metadata_updated',
      changes
    );
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.patch('/:id/discount', operate, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.discount, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assertActive(order);
    assert(
      !order.loyalty_points_redeemed && !order.loyalty_discount_cents,
      409,
      'A bill with redeemed loyalty points cannot receive a manual discount.'
    );
    assert(
      !order.coupon_code,
      409,
      'A coupon bill cannot be combined with or replaced by a manual discount.'
    );
    const items = (
      await db.query(
        'SELECT quantity,unit_price_cents AS "unitPriceCents" FROM order_items WHERE order_id=$1 AND voided_at IS NULL',
        [orderId]
      )
    ).rows;
    const totals = calculateBillTotals(items, v, order.tax_rate_bps, {
      roundOffEnabled: order.round_off_enabled || false,
    });
    await db.query(
      'UPDATE orders SET discount_cents=$1,tax_cents=$2,total_cents=$3,tax_adjustment_cents=0,discount_type=$5,discount_percent_bps=$6,round_off_cents=$7,updated_at=now() WHERE id=$4',
      [
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        orderId,
        v.discountType,
        v.discountPercentBps,
        totals.roundOffCents,
      ]
    );
    const { invalidateOrderPrints } =
      await import('../printing/printing.repository.js');
    await invalidateOrderPrints(db, orderId);
    await recordOrderAction(db, req.user, orderId, 'order.discount_updated', {
      fromCents: order.discount_cents,
      toCents: totals.discountCents,
      discountType: v.discountType,
      discountPercentBps: v.discountPercentBps,
      roundOffCents: totals.roundOffCents,
      reason: v.reason,
    });
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.patch(
  '/:id/status',
  roles('admin', 'manager', 'cashier', 'kitchen', 'waiter'),
  async (req, res) => {
    const orderId = parse(id, req.params.id),
      v = parse(schemas.status, req.body);
    const result = await transaction(async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))"
      );
      const order = await lockOrder(db, orderId);
      assertActive(order);
      assertFulfillmentEditable(order);
      assertStatusTransition(order.status, v.status);
      const shared = await db.query(
        'SELECT 1 FROM kot_items selected JOIN order_items own ON own.id=selected.order_item_id JOIN kot_items other ON other.ticket_id=selected.ticket_id JOIN order_items peer ON peer.id=other.order_item_id WHERE own.order_id=$1 AND own.voided_at IS NULL AND peer.voided_at IS NULL AND peer.order_id<>$1 LIMIT 1',
        [orderId]
      );
      assert(
        !shared.rowCount,
        409,
        'This bill shares kitchen batches with another bill. Advance the batch from the kitchen display.'
      );
      const from = v.status === 'preparing' ? 'open' : 'preparing';
      const tickets = (
        await db.query(
          'UPDATE kot_tickets k SET status=$1,updated_at=now() WHERE EXISTS(SELECT 1 FROM kot_items m JOIN order_items i ON i.id=m.order_item_id WHERE m.ticket_id=k.id AND i.order_id=$2 AND i.voided_at IS NULL) AND k.status=$3 RETURNING id,number',
          [v.status, orderId, from]
        )
      ).rows;
      await db.query(
        'UPDATE orders SET status=$1,updated_at=now() WHERE id=$2',
        [v.status, orderId]
      );
      await syncOrderFromKots(db, orderId, req.user);
      await recordOrderAction(db, req.user, orderId, `order.${v.status}`, {
        tickets: tickets.map((t) => ({ id: t.id, number: Number(t.number) })),
      });
      return getOrder(orderId, db);
    });
    res.json(result);
  }
);
ordersRouter.post('/:id/pay', operate, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.payments, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assertActive(order);
    assertPayments(v.payments, order.total_cents);
    for (const payment of v.payments)
      await db.query(
        'INSERT INTO payments(order_id,method,amount_cents) VALUES($1,$2,$3)',
        [orderId, payment.method, payment.amountCents]
      );
    await db.query(
      "UPDATE orders SET status='completed',payment_status='paid',settled_at=now(),updated_at=now() WHERE id=$1",
      [orderId]
    );
    const { awardLoyalty } = await import('../addons/addons.routes.js');
    await awardLoyalty(db, orderId, req.user.id);
    const { recordCashPayment } = await import('../cash/cash.routes.js');
    await recordCashPayment(db, orderId, req.user.id);
    await recordOrderAction(db, req.user, orderId, 'order.paid', {
      payments: v.payments,
      totalCents: order.total_cents,
    });
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.post('/:id/cancel', serve, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.reason, req.body);
  const result = await transaction(async (db) => {
    // Shared KOTs must observe sibling cancellations in commit order, even
    // when neither bill has ingredients whose row locks would serialize them.
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('poss-bill-lineage'))"
    );
    const order = await lockOrder(db, orderId);
    assertActive(order);
    await cancelUnpaidOrder(db, order, req.user, v.reason);
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.post('/:id/refund', manage, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.reason, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assert(
      order.payment_status === 'paid' && order.status === 'completed',
      409,
      'Only a paid bill can be refunded.'
    );
    await db.query(
      "UPDATE orders SET payment_status='refunded',refund_reason=$1,refunded_at=now(),updated_at=now() WHERE id=$2",
      [v.reason, orderId]
    );
    // Refunds reverse money, not an already completed physical handover.
    if (
      !['delivered', 'collected', 'served'].includes(order.fulfillment_status)
    )
      await setFulfillmentState(db, order, 'cancelled', req.user, {
        reason: 'Bill refunded',
      });
    const { reverseLoyalty } = await import('../addons/addons.routes.js');
    await reverseLoyalty(db, orderId, req.user.id);
    const { recordCashRefund } = await import('../cash/cash.routes.js');
    await recordCashRefund(db, orderId, req.user.id);
    const { markAccountRefunded } =
      await import('../customer-accounts/customer-accounts.routes.js');
    await markAccountRefunded(db, orderId, req.user);
    await recordOrderAction(db, req.user, orderId, 'order.refunded', {
      reason: v.reason,
      amountCents: order.total_cents,
      stockRestored: false,
    });
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.post('/:id/transfer', serve, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.transfer, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    assertActive(order);
    assertFulfillmentEditable(order);
    assert(
      order.type === 'dine_in',
      409,
      'Only dine-in orders can transfer tables.'
    );
    assert(order.table_id !== v.tableId, 400, 'Choose a different table.');
    await lockTables(db, [order.table_id || order.service_table_id, v.tableId]);
    await assertFreeTable(db, v.tableId, orderId);
    const table = (
      await db.query('SELECT name FROM dining_tables WHERE id=$1', [v.tableId])
    ).rows[0];
    await db.query(
      'UPDATE orders SET table_id=$1,service_table_id=NULL,table_name=$2,updated_at=now() WHERE id=$3',
      [v.tableId, table.name, orderId]
    );
    await touchFulfillment(db, orderId);
    await recordOrderAction(db, req.user, orderId, 'order.transferred', {
      fromTable: order.table_name,
      toTable: table.name,
    });
    return getOrder(orderId, db);
  });
  res.json(result);
});
ordersRouter.post('/:id/items', serve, async (req, res) => {
  const orderId = parse(id, req.params.id),
    v = parse(schemas.append, req.body);
  const result = await transaction(async (db) => {
    const order = await lockOrder(db, orderId);
    const hash = requestHash(v);
    if (v.idempotencyKey) {
      const previous = (
        await db.query(
          'SELECT request_hash,action FROM order_mutations WHERE order_id=$1 AND idempotency_key=$2',
          [orderId, v.idempotencyKey]
        )
      ).rows[0];
      if (previous) {
        assert(
          previous.action === 'append' && previous.request_hash === hash,
          409,
          'This request key was used with different item details.'
        );
        return getOrder(orderId, db);
      }
    }
    assertActive(order);
    assertFulfillmentEditable(order);
    const { items, quantities } = await prepareItems(db, v.items, order.type);
    const existing = (
      await db.query(
        'SELECT quantity,unit_price_cents AS "unitPriceCents" FROM order_items WHERE order_id=$1 AND voided_at IS NULL',
        [orderId]
      )
    ).rows;
    assert(
      existing.length + items.length <= 500,
      400,
      'An order can contain at most 500 item lines.'
    );
    const totals = calculateBillTotals(
      [...existing, ...items],
      orderDiscount(order),
      order.tax_rate_bps,
      {
        taxAdjustmentCents:
          order.discount_type === 'percent'
            ? 0
            : order.tax_adjustment_cents || 0,
        roundOffEnabled: order.round_off_enabled || false,
      }
    );
    await consumeStock(db, orderId, quantities, req.user.id);
    const itemIds = await insertItems(db, orderId, items);
    // Automatic KOT printing reads the updated bill balance for its payment QR.
    await db.query(
      "UPDATE orders SET status='open',subtotal_cents=$1,tax_cents=$2,total_cents=$3,discount_cents=$5,round_off_cents=$6,tax_adjustment_cents=$7,updated_at=now() WHERE id=$4",
      [
        totals.subtotalCents,
        totals.taxCents,
        totals.totalCents,
        orderId,
        totals.discountCents,
        totals.roundOffCents,
        totals.taxAdjustmentCents,
      ]
    );
    const ticket = await createKot(db, order, itemIds, req.user);
    if (v.idempotencyKey)
      await db.query(
        'INSERT INTO order_mutations(order_id,idempotency_key,action,request_hash) VALUES($1,$2,$3,$4)',
        [orderId, v.idempotencyKey, 'append', hash]
      );
    await recordOrderAction(db, req.user, orderId, 'order.items_added', {
      kotId: ticket.id,
      kotNumber: ticket.number,
      tickets: ticket.tickets,
      items: items.map((i) => ({ name: i.name, quantity: i.quantity })),
      totalCents: totals.totalCents,
    });
    return getOrder(orderId, db);
  });
  res.json(result);
});

ordersRouter.post('/:id/amend-items', serve, async (req, res) => {
  const orderId = parse(id, req.params.id),
    input = parse(schemas.amendItems, req.body);
  res.json(
    await transaction((db) => amendOrderItems(db, orderId, input, req.user))
  );
});

ordersRouter.post('/:id/split', operate, async (req, res) => {
  const orderId = parse(id, req.params.id),
    input = parse(schemas.splitBill, req.body);
  res.json(await transaction((db) => splitBill(db, orderId, input, req.user)));
});
ordersRouter.post('/:id/merge', operate, async (req, res) => {
  const orderId = parse(id, req.params.id),
    input = parse(schemas.mergeBills, req.body);
  res.json(await transaction((db) => mergeBills(db, orderId, input, req.user)));
});
