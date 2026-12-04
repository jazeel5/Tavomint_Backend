import { Router } from 'express';
import { z } from 'zod';
import { transaction } from '../../db/pool.js';
import { roles } from '../auth/auth.js';
import { id, parse } from '../../shared/validation.js';
import { getOrders } from '../orders/orders.repository.js';
import {
  fulfillmentStates,
  liveFulfillmentStates,
} from './fulfillment-state.js';
import { updateFulfillment } from './fulfillment.service.js';

const staff = roles('admin', 'manager', 'cashier', 'waiter', 'kitchen');
const integer = (fallback, max) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().max(max))
    .optional()
    .transform((value) => value ?? fallback);
const day = z.iso
  .date()
  .refine(
    (value) => value >= '0001-01-01',
    'Use a date from year 0001 onward.'
  );
export const fulfillmentSchemas = {
  query: z
    .object({
      view: z.enum(['live', 'history']).default('live'),
      type: z.enum(['dine_in', 'takeaway', 'delivery']).optional(),
      status: z.enum([...fulfillmentStates, 'all']).optional(),
      deliveryEmployeeId: z.union([id, z.literal('unassigned')]).optional(),
      from: day.optional(),
      to: day.optional(),
      search: z
        .string()
        .trim()
        .max(150)
        .refine(
          (value) => !value.includes('\u0000'),
          'Search cannot contain a null character.'
        )
        .default(''),
      page: integer(1, 1000000),
      pageSize: integer(30, 100),
    })
    .strict()
    .refine(
      (v) => !v.from || !v.to || v.from <= v.to,
      'Start date must be before or equal to end date.'
    ),
  update: z
    .object({
      expectedRevision: z.number().int().positive().max(2147483647),
      status: z.enum(fulfillmentStates).optional(),
      deliveryEmployeeId: id.nullable().optional(),
    })
    .strict()
    .refine(
      (v) => v.status !== undefined || Object.hasOwn(v, 'deliveryEmployeeId'),
      'Choose a status or delivery employee.'
    ),
};

export async function listFulfillmentOrders(db, query) {
  const params = [],
    clauses = [];
  const add = (sql, value) => {
    params.push(value);
    clauses.push(sql.replaceAll('?', `$${params.length}`));
  };
  if (query.view === 'live') {
    add('o.fulfillment_status=ANY(?::text[])', liveFulfillmentStates);
    clauses.push(
      "o.status NOT IN ('cancelled','merged') AND o.payment_status<>'refunded'"
    );
  }
  if (query.status && query.status !== 'all')
    add('o.fulfillment_status=?', query.status);
  if (query.type) add('o.type=?', query.type);
  if (query.deliveryEmployeeId === 'unassigned')
    clauses.push("o.type='delivery' AND o.delivery_employee_id IS NULL");
  else if (query.deliveryEmployeeId)
    add('o.delivery_employee_id=?', query.deliveryEmployeeId);
  if (query.from)
    add(
      "o.created_at >= (?::date::timestamp AT TIME ZONE 'Asia/Kolkata')",
      query.from
    );
  if (query.to)
    add(
      "o.created_at < ((?::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')",
      query.to
    );
  if (query.search) {
    params.push('%' + query.search.replace(/[\\%_]/g, '\\$&') + '%');
    const pos = `$${params.length}`,
      digits = query.search.replace(/\D/g, '');
    let phone = '';
    if (digits) {
      params.push(digits);
      phone = ` OR strpos(regexp_replace(o.customer_phone,'[^0-9]','','g'),$${params.length})>0 OR strpos(regexp_replace(o.customer_alternate_phone,'[^0-9]','','g'),$${params.length})>0`;
    }
    clauses.push(
      `(o.number::text ILIKE ${pos} OR o.customer_name ILIKE ${pos} OR o.customer_phone ILIKE ${pos} OR o.customer_alternate_phone ILIKE ${pos} OR o.table_name ILIKE ${pos} OR o.delivery_employee_name ILIKE ${pos} OR o.notes ILIKE ${pos}${phone})`
    );
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const counts = (
    await db.query(
      `SELECT o.fulfillment_status AS status,count(*)::integer AS count,COALESCE(sum(o.total_cents),0)::bigint AS value FROM orders o ${where} GROUP BY o.fulfillment_status`,
      params
    )
  ).rows;
  const byStatus = Object.fromEntries(
    fulfillmentStates.map((status) => [status, 0])
  );
  let total = 0,
    totalValueCents = 0;
  for (const row of counts) {
    byStatus[row.status] = row.count;
    total += row.count;
    totalValueCents += Number(row.value);
  }
  const byDeliveryStaff = (
    await db.query(
      `SELECT o.delivery_employee_id AS "employeeId",COALESCE(e.name,max(o.delivery_employee_name),'Unassigned') AS "employeeName",count(*)::integer AS "totalOrders",count(*) FILTER(WHERE o.delivery_employee_id IS NOT NULL)::integer AS assigned,count(*) FILTER(WHERE o.fulfillment_status='out_for_delivery')::integer AS "outForDelivery",count(*) FILTER(WHERE o.fulfillment_status='delivered')::integer AS delivered,COALESCE(sum(o.total_cents),0)::bigint AS "totalValueCents" FROM orders o LEFT JOIN employees e ON e.id=o.delivery_employee_id ${where}${where ? ' AND ' : ' WHERE '}o.type='delivery' GROUP BY o.delivery_employee_id,e.name ORDER BY "employeeName",o.delivery_employee_id`,
      params
    )
  ).rows.map((row) => ({
    ...row,
    totalValueCents: Number(row.totalValueCents),
  }));
  params.push(query.pageSize, (query.page - 1) * query.pageSize);
  const ids = (
    await db.query(
      `SELECT o.id FROM orders o ${where} ORDER BY o.created_at DESC,o.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    )
  ).rows.map((row) => row.id);
  const orders = ids.length
    ? await getOrders(db, { orderIds: ids, limit: query.pageSize })
    : [];
  const byId = new Map(orders.map((order) => [order.id, order]));
  return {
    items: ids.map((orderId) => byId.get(orderId)),
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.ceil(total / query.pageSize),
    summary: { totalOrders: total, totalValueCents, byStatus, byDeliveryStaff },
  };
}
export const fulfillmentRouter = Router();
fulfillmentRouter.use(staff);
fulfillmentRouter.get('/orders', async (req, res) => {
  const query = parse(fulfillmentSchemas.query, req.query);
  res.json(
    await transaction(async (db) => {
      await db.query(
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
      );
      return listFulfillmentOrders(db, query);
    })
  );
});
fulfillmentRouter.patch('/orders/:id', async (req, res) => {
  const orderId = parse(id, req.params.id),
    input = parse(fulfillmentSchemas.update, req.body);
  res.json(
    await transaction((db) => updateFulfillment(db, orderId, input, req.user))
  );
});
