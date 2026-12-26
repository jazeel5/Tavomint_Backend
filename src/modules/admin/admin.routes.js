import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { pool, readTransaction, transaction } from '../../db/pool.js';
import { roles, operate } from '../auth/auth.js';
import { id, schemas, parse } from '../../shared/validation.js';
import { assert } from '../../shared/domain.js';
import { audit, publicUser } from '../../shared/audit.js';
import { getOrders } from '../orders/orders.repository.js';
export const adminRouter = Router();
adminRouter.get('/staff/assignable', async (req, res) =>
  res.json(
    (
      await pool.query(
        'SELECT u.id,u.name,u.role,r.name AS "roleName" FROM users u JOIN access_roles r ON r.key=u.role WHERE u.active ORDER BY u.name'
      )
    ).rows
  )
);
adminRouter.get('/staff', roles('admin'), async (req, res) =>
  res.json(
    (
      await pool.query(
        'SELECT u.id,u.name,u.email,u.role,u.active,r.name AS "roleName",r.permissions FROM users u JOIN access_roles r ON r.key=u.role ORDER BY u.name'
      )
    ).rows
  )
);
adminRouter.post('/staff', roles('admin'), async (req, res) => {
  const v = parse(schemas.staff, req.body),
    hash = await bcrypt.hash(v.password, 12);
  const result = await transaction(
    async (db) => {
      const role = (
        await db.query(
          'SELECT name,permissions FROM access_roles WHERE key=$1',
          [v.role]
        )
      ).rows[0];
      assert(role, 400, 'Choose an existing role.');
      const { rows } = await db.query(
        'INSERT INTO users(name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,name,email,role,active',
        [v.name, v.email, hash, v.role]
      );
      await db.query(
        'INSERT INTO employees(linked_user_id,name,job_title,created_by) VALUES($1,$2,$3,$4)',
        [rows[0].id, rows[0].name, role.name, req.user.id]
      );
      await audit(db, req.user.id, 'staff.created', 'user', rows[0].id);
      return publicUser({
        ...rows[0],
        role_name: role.name,
        permissions: role.permissions,
      });
    },
    { accessChange: true }
  );
  res.status(201).json(result);
});
adminRouter.put('/staff/:id', roles('admin'), async (req, res) => {
  const userId = parse(id, req.params.id),
    v = parse(schemas.staffUpdate, req.body);
  const result = await transaction(
    async (db) => {
      const role = (
        await db.query(
          'SELECT name,permissions FROM access_roles WHERE key=$1',
          [v.role]
        )
      ).rows[0];
      assert(role, 400, 'Choose an existing role.');
      // Serialize administrator changes so concurrent demotions cannot remove every admin.
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('poss-staff-administration'))"
      );
      const target = (
        await db.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [userId])
      ).rows[0];
      assert(target, 404, 'Staff member not found.');
      if (!req.company.isDefault) {
        const ownerAccount = await db.query(
          'SELECT 1 FROM tavomint_control.owner_memberships WHERE company_id=$1 AND local_user_id=$2',
          [req.company.id, userId]
        );
        assert(
          !ownerAccount.rowCount,
          403,
          'This owner account is managed from the main company. Company staff cannot change it.'
        );
      }
      if (
        target.role === 'admin' &&
        target.active &&
        (v.role !== 'admin' || !v.active)
      ) {
        const count = await db.query(
          "SELECT count(*)::integer AS count FROM users WHERE active AND role='admin'"
        );
        assert(
          count.rows[0].count > 1,
          409,
          'At least one active administrator must remain.'
        );
      }
      const { rows } = await db.query(
        'UPDATE users SET name=$1,role=$2,active=$3,session_version=session_version+CASE WHEN $3=false OR role<>$2 THEN 1 ELSE 0 END WHERE id=$4 RETURNING id,name,email,role,active',
        [v.name, v.role, v.active, userId]
      );
      if (!v.active || v.role !== target.role)
        await db.query("DELETE FROM public.sessions WHERE sess->>'userId'=$1", [
          userId,
        ]);
      await audit(db, req.user.id, 'staff.updated', 'user', userId);
      return publicUser({
        ...rows[0],
        role_name: role.name,
        permissions: role.permissions,
      });
    },
    { accessChange: true }
  );
  res.json(result);
});
adminRouter.get('/audit', roles('admin'), async (req, res) => {
  res.json(
    (
      await pool.query(
        'SELECT a.id,u.name AS "actorName",a.action,a.entity_type AS "entityType",a.entity_id AS "entityId",a.created_at AS "createdAt" FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.created_at DESC LIMIT 1000'
      )
    ).rows
  );
});
function isoDay(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
function validateDay(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith('0000-') &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
adminRouter.get('/reports', operate, async (req, res) => {
  const to = req.query.to || isoDay(new Date());
  const from = req.query.from || isoDay(new Date(Date.now() - 6 * 86400000));
  assert(
    validateDay(from) && validateDay(to) && from <= to,
    400,
    'Choose valid report dates with the start before the end.'
  );
  assert(
    (Date.parse(to) - Date.parse(from)) / 86400000 <= 366,
    400,
    'Reports may cover at most 367 days.'
  );
  const bounds = [from, to];
  const range =
    "o.settled_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata') AND o.settled_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata') AND o.payment_status='paid'";
  // Read all sections at the same point in time, even as other tills settle bills.
  const { summary, daily, top, payments, active, low, recent } =
    await readTransaction(async (db) => {
      const summary = await db.query(
        `SELECT COALESCE(SUM(o.total_cents),0)::bigint AS sales,count(*)::integer AS count FROM orders o WHERE ${range}`,
        bounds
      );
      const daily = await db.query(
        `SELECT to_char(o.settled_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') AS date,SUM(o.total_cents)::bigint AS "salesCents",count(*)::integer AS "ordersCount" FROM orders o WHERE ${range} GROUP BY 1 ORDER BY 1`,
        bounds
      );
      const top = await db.query(
        `SELECT i.name,SUM(i.quantity)::integer AS quantity,SUM(i.total_cents)::bigint AS "salesCents" FROM order_items i JOIN orders o ON o.id=i.order_id WHERE ${range} AND i.voided_at IS NULL GROUP BY i.name ORDER BY quantity DESC,"salesCents" DESC LIMIT 10`,
        bounds
      );
      const payments = await db.query(
        `SELECT p.method,SUM(p.amount_cents)::bigint AS "amountCents" FROM payments p JOIN orders o ON o.id=p.order_id WHERE ${range} AND NOT p.voided GROUP BY p.method ORDER BY p.method`,
        bounds
      );
      const active = await db.query(
        "SELECT count(*)::integer AS count FROM orders WHERE status IN ('open','preparing','ready')"
      );
      const low = await db.query(
        'SELECT count(*)::integer AS count FROM inventory WHERE quantity<=low_stock_threshold'
      );
      const recent = await getOrders(db, {
        status: 'all',
        limit: 8,
        settledFrom: from,
        settledTo: to,
      });
      return { summary, daily, top, payments, active, low, recent };
    });
  const sales = Number(summary.rows[0].sales),
    count = summary.rows[0].count;
  res.json({
    summary: {
      salesCents: sales,
      ordersCount: count,
      averageOrderCents: count ? Math.round(sales / count) : 0,
      activeOrders: active.rows[0].count,
      lowStockCount: low.rows[0].count,
    },
    dailySales: daily.rows.map((r) => ({
      ...r,
      salesCents: Number(r.salesCents),
    })),
    topItems: top.rows.map((r) => ({ ...r, salesCents: Number(r.salesCents) })),
    payments: payments.rows.map((r) => ({
      ...r,
      amountCents: Number(r.amountCents),
    })),
    recentOrders: recent,
  });
});
