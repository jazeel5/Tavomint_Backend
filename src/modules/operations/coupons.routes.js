import { Router } from 'express';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { manage, roles } from '../auth/auth.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { operationsSchemas, uuid } from './operations.schemas.js';
import { calculateCouponDiscount, previewCoupon } from './operations.domain.js';
export const couponsRouter = Router();
const floor = roles('admin', 'manager', 'cashier', 'waiter');
const couponCheck = z
  .object({
    code: z.string(),
    subtotalCents: z.number().int().min(0).max(2147483647),
  })
  .strict();
const couponSelect = `SELECT c.id,c.code,c.kind,c.value,c.min_subtotal_cents AS "minSubtotalCents",c.max_discount_cents AS "maxDiscountCents",c.starts_at AS "startsAt",c.expires_at AS "expiresAt",c.usage_limit AS "usageLimit",c.active,(SELECT COUNT(*)::integer FROM coupon_redemptions r WHERE r.coupon_id=c.id) AS "usesCount" FROM coupons c`;
async function couponByCode(db, code, lock = false) {
  const normalized = z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{2,32}$/)
    .parse(code);
  if (lock)
    await db.query('SELECT id FROM coupons WHERE code=$1 FOR UPDATE', [
      normalized,
    ]);
  const coupon = (
    await db.query(`${couponSelect} WHERE c.code=$1`, [normalized])
  ).rows[0];
  assert(coupon, 404, 'Coupon not found.');
  return coupon;
}
// Use both exports in the same order-creation transaction. Preview never consumes a use.
export async function applyCoupon(db, code, subtotalCents) {
  const coupon = await couponByCode(db, code, true);
  return {
    couponId: coupon.id,
    code: coupon.code,
    discountCents: calculateCouponDiscount(coupon, subtotalCents),
  };
}
export async function consumeCoupon(db, couponId, orderId, userId) {
  await db.query(
    'INSERT INTO coupon_redemptions(coupon_id,order_id,actor_id) VALUES($1,$2,$3)',
    [couponId, orderId, userId]
  );
}
couponsRouter.get('/coupons', manage, async (req, res) =>
  res.json(
    (await pool.query(`${couponSelect} ORDER BY c.created_at DESC`)).rows
  )
);
couponsRouter.post('/coupons/validate', floor, async (req, res) => {
  const value = couponCheck.parse(req.body);
  const coupon = await couponByCode(pool, value.code);
  res.json({
    couponId: coupon.id,
    code: coupon.code,
    discountCents: calculateCouponDiscount(coupon, value.subtotalCents),
  });
});
couponsRouter.post('/coupons/preview', floor, async (req, res) => {
  const value = couponCheck.parse(req.body);
  const coupon = await couponByCode(pool, value.code);
  res.json(previewCoupon(coupon, value.subtotalCents));
});
couponsRouter.post('/coupons', manage, async (req, res) => {
  const value = operationsSchemas.coupon.parse(req.body);
  const result = await transaction(async (db) => {
    const { rows } = await db.query(
      'INSERT INTO coupons(code,kind,value,min_subtotal_cents,max_discount_cents,starts_at,expires_at,usage_limit,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
      [
        value.code,
        value.kind,
        value.value,
        value.minSubtotalCents,
        value.maxDiscountCents ?? null,
        value.startsAt || null,
        value.expiresAt || null,
        value.usageLimit ?? null,
        value.active,
      ]
    );
    await audit(db, req.user.id, 'coupon.created', 'coupon', rows[0].id);
    return (await db.query(`${couponSelect} WHERE c.id=$1`, [rows[0].id]))
      .rows[0];
  });
  res.status(201).json(result);
});
couponsRouter.put('/coupons/:id', manage, async (req, res) => {
  const couponId = uuid.parse(req.params.id),
    value = operationsSchemas.coupon.parse(req.body);
  const result = await transaction(async (db) => {
    const { rowCount } = await db.query(
      'UPDATE coupons SET code=$1,kind=$2,value=$3,min_subtotal_cents=$4,max_discount_cents=$5,starts_at=$6,expires_at=$7,usage_limit=$8,active=$9 WHERE id=$10',
      [
        value.code,
        value.kind,
        value.value,
        value.minSubtotalCents,
        value.maxDiscountCents ?? null,
        value.startsAt || null,
        value.expiresAt || null,
        value.usageLimit ?? null,
        value.active,
        couponId,
      ]
    );
    assert(rowCount, 404, 'Coupon not found.');
    await audit(db, req.user.id, 'coupon.updated', 'coupon', couponId);
    return (await db.query(`${couponSelect} WHERE c.id=$1`, [couponId]))
      .rows[0];
  });
  res.json(result);
});
couponsRouter.delete('/coupons/:id', manage, async (req, res) => {
  const couponId = uuid.parse(req.params.id);
  await transaction(async (db) => {
    assert(
      (
        await db.query('UPDATE coupons SET active=false WHERE id=$1', [
          couponId,
        ])
      ).rowCount,
      404,
      'Coupon not found.'
    );
    await audit(db, req.user.id, 'coupon.archived', 'coupon', couponId);
  });
  res.json({ ok: true });
});
