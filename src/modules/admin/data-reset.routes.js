import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { config } from '../../config/env.js';
import { assert } from '../../shared/domain.js';
import { parse } from '../../shared/validation.js';
import { audit } from '../../shared/audit.js';
import { roles } from '../auth/auth.js';
import {
  resetTables,
  resetGroups,
  readResetCounts,
  resetFingerprint,
  signResetReview,
  verifyResetReview,
} from './data-reset.js';

export const dataResetRouter = Router();
dataResetRouter.use(roles('admin'));
const lastReset = async (db) =>
  (
    await db.query(
      'SELECT id FROM data_resets ORDER BY created_at DESC,id DESC LIMIT 1'
    )
  ).rows[0]?.id || null;
const activeJobs = async (db) =>
  Number(
    (
      await db.query(
        "SELECT count(*)::integer AS count FROM print_jobs WHERE status IN ('claimed','printing')"
      )
    ).rows[0].count
  );

dataResetRouter.get('/preview', async (req, res) => {
  const result = await transaction(async (db) => {
    const counts = await readResetCounts(db);
    const review = {
      requestId: randomUUID(),
      userId: req.user.id,
      companyId: req.company.id,
      sessionVersion: req.session.sessionVersion,
      expiresAt: Date.now() + 5 * 60 * 1000,
      fingerprint: resetFingerprint(counts, await lastReset(db)),
    };
    return {
      requestId: review.requestId,
      reviewToken: signResetReview(review, config.sessionSecret),
      expiresAt: review.expiresAt,
      groups: resetGroups.map(([label, tables]) => ({
        label,
        count: tables.reduce((sum, table) => sum + counts[table], 0),
      })),
      activePrintJobs: await activeJobs(db),
    };
  });
  res.json(result);
});

const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => req.user.id,
  message: {
    error: { message: 'Too many reset attempts. Try again in 15 minutes.' },
  },
});
dataResetRouter.post('/', resetLimiter, async (req, res) => {
  const v = parse(
    z
      .object({
        requestId: z.uuid(),
        reviewToken: z.string().max(2048),
        confirmation: z.literal('DELETE ALL DATA'),
        currentPassword: z.string().min(1).max(200),
      })
      .strict(),
    req.body
  );
  const user =
    req.owner ||
    (
      await pool.query('SELECT password_hash FROM users WHERE id=$1', [
        req.user.id,
      ])
    ).rows[0];
  assert(
    user && (await bcrypt.compare(v.currentPassword, user.password_hash)),
    400,
    'Current password is incorrect.'
  );
  const result = await transaction(
    async (db) => {
      // The exclusive reset lock waits for existing business transactions. Future
      // transactions wait here, then reject old sessions before changing anything.
      const current = (
        await db.query(
          `SELECT role,password_hash FROM ${req.owner ? 'public.' : ''}users WHERE id=$1`,
          [req.owner?.id || req.user.id]
        )
      ).rows[0];
      assert(
        current?.role === 'admin' &&
          current.password_hash === user.password_hash,
        403,
        'Administrator credentials changed. Sign in and review again.'
      );
      const previous = (
        await db.query(
          'SELECT id,actor_id,created_at FROM data_resets WHERE id=$1',
          [v.requestId]
        )
      ).rows[0];
      if (previous) {
        assert(
          previous.actor_id === req.user.id,
          409,
          'This request belongs to a different administrator.'
        );
        return {
          ok: true,
          resetId: previous.id,
          resetAt: previous.created_at,
          alreadyCompleted: true,
        };
      }
      const review = verifyResetReview(
        v.reviewToken,
        config.sessionSecret,
        req.user.id,
        req.session.sessionVersion
      );
      assert(
        review.requestId === v.requestId && review.companyId === req.company.id,
        400,
        'Open a new deletion review before continuing.'
      );
      // Lock all affected tables before counting. Explicit RESTRICT leaves every
      // preserved relation intact and fails closed if a new FK dependency exists.
      await db.query(
        `LOCK TABLE ${[...resetTables, 'employees', 'inventory', 'dining_tables', 'users'].map((name) => `"${name}"`).join(',')} IN ACCESS EXCLUSIVE MODE`
      );
      const counts = await readResetCounts(db);
      assert(
        review.fingerprint === resetFingerprint(counts, await lastReset(db)),
        409,
        'Restaurant data changed since this review. Close it and review the current data again.'
      );
      assert(
        (await activeJobs(db)) === 0,
        409,
        'A printer job is in progress. Wait for it to finish, then review again.'
      );
      await db.query(
        `TRUNCATE TABLE ${resetTables.map((name) => `"${name}"`).join(',')} CONTINUE IDENTITY RESTRICT`
      );
      await db.query('UPDATE inventory SET quantity=0');
      await db.query('UPDATE dining_tables SET assigned_to=NULL');
      await db.query(`UPDATE employees SET
      attendance_start_on=CASE WHEN active AND attendance_start_on IS NOT NULL AND (attendance_end_on IS NULL OR attendance_end_on >= (now() AT TIME ZONE 'Asia/Kolkata')::date)
        THEN GREATEST(attendance_start_on,(now() AT TIME ZONE 'Asia/Kolkata')::date) ELSE NULL END,
      attendance_end_on=CASE WHEN active AND attendance_start_on IS NOT NULL AND (attendance_end_on IS NULL OR attendance_end_on >= (now() AT TIME ZONE 'Asia/Kolkata')::date)
        THEN attendance_end_on ELSE NULL END,
      revision=revision+1,updated_at=now()`);
      await db.query('UPDATE users SET session_version=session_version+1');
      await db.query(
        "DELETE FROM public.sessions WHERE sess->>'companyId'=$1 OR ($2 AND sess->>'companyId' IS NULL)",
        [req.company.id, req.company.isDefault]
      );
      const receipt = (
        await db.query(
          'INSERT INTO data_resets(id,actor_id,counts) VALUES($1,$2,$3) RETURNING created_at',
          [v.requestId, req.user.id, JSON.stringify(counts)]
        )
      ).rows[0];
      await audit(db, req.user.id, 'data.reset', 'data_reset', v.requestId);
      return {
        ok: true,
        resetId: v.requestId,
        resetAt: receipt.created_at,
        alreadyCompleted: false,
      };
    },
    { dataReset: true }
  );
  res.json(result);
});
