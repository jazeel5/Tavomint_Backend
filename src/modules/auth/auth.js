import { setLoginPersistence } from './session-policy.js';
import { companySummary } from '../companies/company-middleware.js';
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { rawPool, pool, transaction } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
import { schemas, parse } from '../../shared/validation.js';
import { publicUser, audit } from '../../shared/audit.js';
import { config } from '../../config/env.js';
import { staffRequestContext } from '../../db/request-context.js';
export const csrfToken = (req) =>
  (req.session.csrfToken ||= randomBytes(32).toString('hex'));
export function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('Origin');
  const allowedOrigins = new Set([config.clientOrigin]);
  if (!config.production) {
    const configured = new URL(config.clientOrigin);
    if (['localhost', '127.0.0.1'].includes(configured.hostname)) {
      for (const hostname of ['localhost', '127.0.0.1']) {
        const alternate = new URL(configured);
        alternate.hostname = hostname;
        allowedOrigins.add(alternate.origin);
      }
    }
    allowedOrigins.add(`http://localhost:${config.port}`);
    allowedOrigins.add(`http://127.0.0.1:${config.port}`);
  }
  if (origin && !allowedOrigins.has(origin))
    return res
      .status(403)
      .json({ error: { message: 'Request origin is not allowed.' } });
  const expected = req.session.csrfToken,
    received = req.get('X-CSRF-Token');
  if (
    !expected ||
    !received ||
    Buffer.byteLength(expected) !== Buffer.byteLength(received) ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(received))
  )
    return res.status(403).json({
      error: {
        message: 'Your security token expired. Refresh the page and try again.',
      },
    });
  next();
}
export async function requireAuth(req, res, next) {
  assert(req.session.userId, 401, 'Sign in to continue.');
  const { rows } = await pool.query(
    'SELECT u.*,r.name AS role_name,r.permissions FROM users u JOIN access_roles r ON r.key=u.role WHERE u.id=$1',
    [req.session.userId]
  );
  assert(
    rows[0]?.active,
    401,
    'Your account is unavailable. Please sign in again.'
  );
  assert(
    req.session.sessionVersion === rows[0].session_version,
    401,
    'Your session expired. Please sign in again.'
  );
  let owner;
  if (req.session.ownerUserId) {
    owner = (
      await rawPool.query('SELECT * FROM public.users WHERE id=$1', [
        req.session.ownerUserId,
      ])
    ).rows[0];
    assert(
      owner?.active &&
        owner.role === 'admin' &&
        owner.session_version === req.session.ownerSessionVersion,
      401,
      'Your owner session expired. Sign in again.'
    );
    if (!req.company.isDefault) {
      const member = await rawPool.query(
        'SELECT 1 FROM tavomint_control.owner_memberships WHERE owner_user_id=$1 AND company_id=$2 AND local_user_id=$3',
        [owner.id, req.company.id, rows[0].id]
      );
      assert(
        member.rowCount,
        401,
        'Your company access expired. Sign in again.'
      );
    } else
      assert(
        owner.id === rows[0].id,
        401,
        'Your owner session expired. Sign in again.'
      );
  } else if (req.company.isDefault && rows[0].role === 'admin') owner = rows[0];
  req.owner = owner;
  req.user = {
    ...publicUser(rows[0]),
    company: companySummary(req.company),
    isOwner: Boolean(owner),
  };
  staffRequestContext.run(
    {
      userId: req.user.id,
      sessionVersion: req.session.sessionVersion,
      ...(owner
        ? { ownerId: owner.id, ownerVersion: owner.session_version }
        : {}),
    },
    next
  );
}
export const roles =
  (..._legacyDefaults) =>
  (req, res, next) => {
    // All staff routers are protected centrally by method-specific capabilities.
    // These legacy hooks must never authorize a route outside that boundary.
    assert(
      req.permissionChecked,
      403,
      'You do not have permission to perform this action.'
    );
    next();
  };
export const manage = roles('admin', 'manager');
export const operate = roles('admin', 'manager', 'cashier');
export const serve = roles('admin', 'manager', 'cashier', 'waiter');
const saveSession = (req) =>
  new Promise((resolve, reject) =>
    req.session.save((e) => (e ? reject(e) : resolve()))
  );
const regenerate = (req) =>
  new Promise((resolve, reject) =>
    req.session.regenerate((e) => (e ? reject(e) : resolve()))
  );
export const authRouter = Router();
authRouter.get('/csrf', async (req, res) => {
  const token = csrfToken(req);
  await saveSession(req);
  res.json({ csrfToken: token });
});
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    error: { message: 'Too many sign-in attempts. Try again in 15 minutes.' },
  },
  skipSuccessfulRequests: true,
});
// A fixed dummy hash keeps unknown-account verification comparable to password checks.
const dummyHash = bcrypt.hashSync(randomBytes(24).toString('hex'), 12);
authRouter.post('/login', loginLimiter, async (req, res) => {
  const input = parse(schemas.login, req.body);
  const { rows } = await pool.query(
    'SELECT u.*,r.name AS role_name,r.permissions FROM users u JOIN access_roles r ON r.key=u.role WHERE u.email=$1',
    [input.email]
  );
  const user = rows[0];
  const valid = await bcrypt.compare(
    input.password,
    user?.password_hash || dummyHash
  );
  assert(valid && user?.active, 401, 'Email or password is incorrect.');
  await regenerate(req);
  setLoginPersistence(req.session, input.rememberMe);
  req.session.companyId = req.company.id;
  req.session.userId = user.id;
  if (req.company.isDefault && user.role === 'admin') {
    req.session.ownerUserId = user.id;
    req.session.ownerSessionVersion = user.session_version;
  }
  req.session.sessionVersion = user.session_version;
  const token = csrfToken(req);
  await saveSession(req);
  await audit(pool, user.id, 'auth.login', 'user', user.id);
  res.json({
    user: {
      ...publicUser(user),
      company: companySummary(req.company),
      isOwner: req.company.isDefault && user.role === 'admin',
    },
    csrfToken: token,
  });
});
authRouter.get('/me', requireAuth, (req, res) =>
  res.json({ user: req.user, csrfToken: csrfToken(req) })
);
authRouter.post('/logout', async (req, res) => {
  await new Promise((resolve, reject) =>
    req.session.destroy((e) => (e ? reject(e) : resolve()))
  );
  res
    .clearCookie('poss.sid', {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.production,
      path: '/',
    })
    .json({ ok: true });
});
authRouter.post('/password', requireAuth, async (req, res) => {
  assert(
    !req.user.isOwner || req.company.isDefault,
    400,
    'Switch to the main company to change your owner password.'
  );
  if (!req.company.isDefault) {
    const mirror = await rawPool.query(
      'SELECT 1 FROM tavomint_control.owner_memberships WHERE company_id=$1 AND local_user_id=$2',
      [req.company.id, req.user.id]
    );
    assert(
      !mirror.rowCount,
      400,
      'The owner account is managed from the main company.'
    );
  }
  const input = parse(schemas.password, req.body);
  const newHash = await bcrypt.hash(input.newPassword, 12);
  const version = await transaction(async (db) => {
    const { rows } = await db.query(
      'SELECT password_hash,active,session_version FROM users WHERE id=$1 FOR UPDATE',
      [req.user.id]
    );
    assert(
      rows[0]?.active && rows[0].session_version === req.session.sessionVersion,
      401,
      'Your session expired. Please sign in again.'
    );
    assert(
      await bcrypt.compare(input.currentPassword, rows[0].password_hash),
      400,
      'Current password is incorrect.'
    );
    const changed = await db.query(
      'UPDATE users SET password_hash=$1,session_version=session_version+1 WHERE id=$2 RETURNING session_version',
      [newHash, req.user.id]
    );
    await db.query(
      "DELETE FROM public.sessions WHERE (sess->>'userId'=$1 OR sess->>'ownerUserId'=$1) AND sid<>$2",
      [req.user.id, req.sessionID]
    );
    await audit(db, req.user.id, 'auth.password_changed', 'user', req.user.id);
    return changed.rows[0].session_version;
  });
  req.session.sessionVersion = version;
  if (req.user.isOwner) req.session.ownerSessionVersion = version;
  await saveSession(req);
  res.json({ ok: true });
});
