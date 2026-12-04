import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { manage, roles } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { id, parse, phoneSchema } from '../../shared/validation.js';

export const fulfillmentStaffSchemas = {
  list: z.object({ includeInactive: z.enum(['0', '1']).default('0') }).strict(),
  create: z
    .object({
      name: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .refine(
          (value) => !value.includes('\u0000'),
          'Staff name cannot contain a null character.'
        ),
      phone: phoneSchema.default(''),
      idempotencyKey: id,
    })
    .strict(),
};

// Floor staff can assign a delivery person without reading payroll records or
// granting that person a website account. Keep this projection deliberately
// separate from payroll's employee query, including on idempotent replays.
const staffSelect = `SELECT id,name,phone,job_title AS "jobTitle",active,linked_user_id AS "linkedUserId" FROM employees`;
async function getStaff(db, staffId) {
  const staff = (await db.query(`${staffSelect} WHERE id=$1`, [staffId]))
    .rows[0];
  assert(staff, 404, 'Staff member not found.');
  return staff;
}

export const fulfillmentStaffRouter = Router();
fulfillmentStaffRouter.get(
  '/',
  roles('admin', 'manager', 'cashier', 'waiter', 'kitchen'),
  async (req, res) => {
    const { includeInactive } = parse(fulfillmentStaffSchemas.list, req.query);
    const { rows } = await pool.query(
      `${staffSelect} ${includeInactive === '1' ? '' : 'WHERE active'} ORDER BY active DESC,name,id`
    );
    res.json({ items: rows });
  }
);

fulfillmentStaffRouter.post('/', manage, async (req, res) => {
  const value = parse(fulfillmentStaffSchemas.create, req.body);
  // A distinct request payload prevents a key reused across the payroll and
  // delivery forms from being mistaken for an equivalent employee creation.
  const requestHash = createHash('sha256')
    .update(JSON.stringify({ action: 'delivery-staff.create', ...value }))
    .digest('hex');
  const result = await transaction(async (db) => {
    // Match payroll's lock namespace and database uniqueness constraint.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `employee-create:${req.user.id}:${value.idempotencyKey}`,
    ]);
    const prior = (
      await db.query(
        'SELECT id,creation_hash FROM employees WHERE created_by=$1 AND creation_key=$2',
        [req.user.id, value.idempotencyKey]
      )
    ).rows[0];
    if (prior) {
      assert(
        prior.creation_hash === requestHash,
        409,
        'This request key was already used for another staff profile.'
      );
      return { data: await getStaff(db, prior.id), replay: true };
    }
    const row = (
      await db.query(
        `INSERT INTO employees(name,phone,job_title,monthly_salary_cents,linked_user_id,created_by,creation_key,creation_hash)
         VALUES($1,$2,'Delivery',0,NULL,$3,$4,$5) RETURNING id`,
        [
          value.name,
          value.phone,
          req.user.id,
          value.idempotencyKey,
          requestHash,
        ]
      )
    ).rows[0];
    await audit(db, req.user.id, 'employee.created', 'employee', row.id);
    return { data: await getStaff(db, row.id), replay: false };
  });
  res.status(result.replay ? 200 : 201).json(result.data);
});
