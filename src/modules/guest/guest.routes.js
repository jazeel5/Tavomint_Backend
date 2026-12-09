import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { pool, transaction } from '../../db/pool.js';
import { manage, serve } from '../auth/auth.js';
import { assert, calculateBillTotals } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { getOrder, orderEvent } from '../orders/orders.repository.js';
import { getSettings, getPublicMenu } from '../catalog/catalog.repository.js';
import {
  createOrder,
  prepareItems,
  requestHash,
} from '../orders/order.service.js';
import {
  schemas,
  parse,
  phoneSchema,
  mealSelectionsSchema,
} from '../../shared/validation.js';

export const guestPublicRouter = Router();
export const guestStaffRouter = Router();
const uuid = z.uuid();
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const text = z.string().trim().max(1000).default('');
const guestItem = z
  .object({
    menuItemId: uuid,
    comboChoices: mealSelectionsSchema,
    complimentaryChoices: mealSelectionsSchema,
    variantId: uuid.nullish(),
    addOnIds: z
      .array(uuid)
      .max(30)
      .default([])
      .refine(
        (value) => new Set(value).size === value.length,
        'Select each extra only once.'
      )
      .transform((value) => [...value].sort()),
    quantity: z.number().int().min(1).max(20),
    notes: z.string().trim().max(300).default(''),
  })
  .strict();
export const guestOrderSchema = z
  .object({
    clientKey: uuid,
    guestName: z.string().trim().max(120).default(''),
    guestPhone: phoneSchema.default(''),
    notes: text,
    items: z.array(guestItem).min(1).max(40),
  })
  .strict();
export const guestServiceSchema = z
  .object({
    clientKey: uuid,
    kind: z.enum(['water', 'waiter', 'bill']),
    notes: z.string().trim().max(500).default(''),
  })
  .strict();
export const guestLinkSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(['table', 'kiosk']),
    tableId: uuid.nullish(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === 'table' && !value.tableId)
      ctx.addIssue({
        code: 'custom',
        path: ['tableId'],
        message: 'Choose a table for its QR menu.',
      });
    if (value.kind === 'kiosk' && value.tableId)
      ctx.addIssue({
        code: 'custom',
        path: ['tableId'],
        message: 'A takeaway kiosk cannot be assigned to a dining table.',
      });
  });
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
const linkSelect = `SELECT l.id,l.name,l.kind,l.table_id AS "tableId",t.name AS "tableName",l.active,l.created_at AS "createdAt",l.updated_at AS "updatedAt" FROM guest_links l LEFT JOIN dining_tables t ON t.id=l.table_id`;
const requestSelect = `SELECT r.id,r.link_id AS "linkId",l.name AS "linkName",r.kind,r.status,r.table_id AS "tableId",r.table_name AS "tableName",r.order_type AS "orderType",r.guest_name AS "guestName",r.guest_phone AS "guestPhone",r.notes,r.items,r.quoted_subtotal_cents AS "quotedSubtotalCents",r.quoted_tax_cents AS "quotedTaxCents",r.quoted_total_cents AS "quotedTotalCents",r.quoted_round_off_cents AS "quotedRoundOffCents",r.quoted_round_off_enabled AS "quotedRoundOffEnabled",r.order_id AS "orderId",o.number::text AS "orderNumber",r.reason,u.name AS "handledByName",r.created_at AS "createdAt",r.updated_at AS "updatedAt" FROM guest_requests r JOIN guest_links l ON l.id=r.link_id LEFT JOIN orders o ON o.id=r.order_id LEFT JOIN users u ON u.id=r.handled_by`;

export function allowedGuestOrigin(origin) {
  if (!origin) return true; // API clients still need an unguessable link token.
  const allowed = new Set([config.clientOrigin]);
  if (!config.production) {
    const configured = new URL(config.clientOrigin);
    if (['localhost', '127.0.0.1'].includes(configured.hostname)) {
      for (const hostname of ['localhost', '127.0.0.1']) {
        const value = new URL(configured);
        value.hostname = hostname;
        allowed.add(value.origin);
      }
    }
    allowed.add(`http://localhost:${config.port}`);
    allowed.add(`http://127.0.0.1:${config.port}`);
  }
  return allowed.has(origin);
}
const reads = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 600,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    error: { message: 'Too many menu requests. Please wait a few minutes.' },
  },
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.token || ''}`,
});
const writes = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    error: {
      message:
        'Too many requests from this menu. Please ask a team member for help.',
    },
  },
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.params.token || ''}`,
});
guestPublicRouter.use((req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  if (!['GET', 'HEAD'].includes(req.method)) {
    assert(
      allowedGuestOrigin(req.get('Origin')) &&
        req.get('Sec-Fetch-Site') !== 'cross-site',
      403,
      'Requests must be made from this restaurant menu.'
    );
  }
  next();
});
async function publicLink(db, rawToken, lock = false) {
  const token = tokenSchema.safeParse(rawToken);
  assert(
    token.success,
    404,
    'This menu link is unavailable. Ask a team member for a current QR code.'
  );
  const result = (
    await db.query(
      `${linkSelect} WHERE l.token_hash=$1 AND l.active${lock ? ' FOR SHARE OF l' : ''}`,
      [tokenHash(token.data)]
    )
  ).rows[0];
  assert(
    result && (result.kind === 'kiosk' || result.tableId),
    404,
    'This menu link is unavailable. Ask a team member for a current QR code.'
  );
  return result;
}
async function getRequest(db, id) {
  return (await db.query(`${requestSelect} WHERE r.id=$1`, [id])).rows[0];
}
function publicRequest(value) {
  return {
    id: value.id,
    kind: value.kind,
    status: value.status,
    orderNumber: value.orderNumber || null,
    reason: value.status === 'rejected' ? value.reason : '',
    quotedTotalCents: value.quotedTotalCents,
    quotedRoundOffCents: value.quotedRoundOffCents,
    quotedRoundOffEnabled: value.quotedRoundOffEnabled,
    createdAt: value.createdAt,
  };
}
async function quote(db, items, type, { roundOffEnabled } = {}) {
  const prepared = await prepareItems(db, items, type),
    settings = await getSettings(db);
  const totals = calculateBillTotals(prepared.items, {}, settings.taxRateBps, {
    roundOffEnabled: roundOffEnabled ?? settings.roundOffEnabled ?? true,
  });
  return {
    items: items.map((input, index) => {
      const lines = prepared.items.filter((item) => item.sourceIndex === index);
      const totalCents = lines.reduce(
        (sum, item) => sum + item.unitPriceCents * item.quantity,
        0
      );
      return {
        ...input,
        name: lines
          .map((item) => item.name + (item.isComplimentary ? ' (free)' : ''))
          .join(' + '),
        unitPriceCents: totalCents / input.quantity,
        totalCents,
      };
    }),
    totals,
  };
}
guestPublicRouter.get('/:token', reads, async (req, res) => {
  const link = await publicLink(pool, req.params.token);
  const settings = await getSettings();
  const categories = (
    await pool.query('SELECT id,name,color FROM categories ORDER BY name')
  ).rows;
  const items = await getPublicMenu();
  res.json({
    restaurant: {
      name: settings.restaurantName,
      address: settings.address,
      phone: settings.phone,
      currency: settings.currency,
      taxRateBps: settings.taxRateBps,
      roundOffEnabled: settings.roundOffEnabled ?? true,
    },
    link: { name: link.name, kind: link.kind, tableName: link.tableName },
    categories: categories.filter((category) =>
      items.some((item) => item.categoryId === category.id)
    ),
    items,
  });
});
async function submit(req, res, service = false) {
  const value = (service ? guestServiceSchema : guestOrderSchema).parse(
      req.body
    ),
    kind = service ? value.kind : 'order';
  let replay = false;
  const result = await transaction(async (db) => {
    const link = await publicLink(db, req.params.token, true);
    if (service)
      assert(
        link.kind === 'table',
        400,
        'Service calls are only available at dining tables.'
      );
    const hash = requestHash({ kind, ...value });
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `guest-queue:${link.id}`,
    ]);
    const old = (
      await db.query(
        'SELECT id,request_hash FROM guest_requests WHERE link_id=$1 AND client_key=$2',
        [link.id, value.clientKey]
      )
    ).rows[0];
    if (old) {
      assert(
        old.request_hash === hash,
        409,
        'This request key was already used for different details.'
      );
      replay = true;
      return getRequest(db, old.id);
    }
    const pending = (
      await db.query(
        "SELECT count(*)::integer AS count FROM guest_requests WHERE link_id=$1 AND status='pending'",
        [link.id]
      )
    ).rows[0].count;
    assert(
      pending < 25,
      429,
      'This menu has several requests waiting. Please ask a team member for help.'
    );
    const priced = service
      ? { items: [], totals: { subtotalCents: 0, taxCents: 0, totalCents: 0 } }
      : await quote(
          db,
          value.items,
          link.kind === 'table' ? 'dine_in' : 'takeaway'
        );
    const inserted = await db.query(
      `INSERT INTO guest_requests(link_id,client_key,request_hash,kind,table_id,table_name,order_type,guest_name,guest_phone,notes,items,quoted_subtotal_cents,quoted_tax_cents,quoted_total_cents,quoted_round_off_enabled,quoted_round_off_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [
        link.id,
        value.clientKey,
        hash,
        kind,
        link.tableId,
        link.tableName,
        link.kind === 'table' ? 'dine_in' : 'takeaway',
        value.guestName || '',
        value.guestPhone || '',
        value.notes,
        JSON.stringify(priced.items),
        priced.totals.subtotalCents,
        priced.totals.taxCents,
        priced.totals.totalCents,
        priced.totals.roundOffEnabled || false,
        priced.totals.roundOffCents || 0,
      ]
    );
    return getRequest(db, inserted.rows[0].id);
  });
  res.status(replay ? 200 : 201).json(publicRequest(result));
}
guestPublicRouter.post('/:token/orders', writes, (req, res) =>
  submit(req, res)
);
guestPublicRouter.post('/:token/service', writes, (req, res) =>
  submit(req, res, true)
);
guestPublicRouter.get('/:token/requests', reads, async (req, res) => {
  const link = await publicLink(pool, req.params.token),
    key = uuid.parse(req.query.clientKey);
  const row = (
    await pool.query(
      `${requestSelect} WHERE r.link_id=$1 AND r.client_key=$2`,
      [link.id, key]
    )
  ).rows[0];
  assert(row, 404, 'Request not found.');
  res.json(publicRequest(row));
});
guestPublicRouter.get('/:token/requests/:id', reads, async (req, res) => {
  const link = await publicLink(pool, req.params.token),
    id = uuid.parse(req.params.id),
    key = uuid.parse(req.query.clientKey);
  const row = (
    await pool.query(
      `${requestSelect} WHERE r.id=$1 AND r.link_id=$2 AND r.client_key=$3`,
      [id, link.id, key]
    )
  ).rows[0];
  assert(row, 404, 'Request not found.');
  res.json(publicRequest(row));
});

guestStaffRouter.use(['/guest-links', '/guest-requests'], serve);
guestStaffRouter.get('/guest-links', manage, async (req, res) =>
  res.json((await pool.query(`${linkSelect} ORDER BY l.created_at DESC`)).rows)
);
guestStaffRouter.post('/guest-links', manage, async (req, res) => {
  const value = guestLinkSchema.parse(req.body),
    token = randomBytes(32).toString('base64url');
  const link = await transaction(async (db) => {
    if (value.tableId)
      assert(
        (
          await db.query('SELECT id FROM dining_tables WHERE id=$1', [
            value.tableId,
          ])
        ).rowCount,
        404,
        'Table not found.'
      );
    const result = await db.query(
      'INSERT INTO guest_links(name,kind,table_id,token_hash,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [
        value.name,
        value.kind,
        value.tableId || null,
        tokenHash(token),
        req.user.id,
      ]
    );
    await audit(
      db,
      req.user.id,
      'guest_link.created',
      'guest_link',
      result.rows[0].id
    );
    return (await db.query(`${linkSelect} WHERE l.id=$1`, [result.rows[0].id]))
      .rows[0];
  });
  res.status(201).json({ ...link, path: `/guest/${token}` });
});
guestStaffRouter.post('/guest-links/:id/rotate', manage, async (req, res) => {
  const id = uuid.parse(req.params.id),
    token = randomBytes(32).toString('base64url');
  z.object({}).strict().parse(req.body);
  const result = await transaction(async (db) => {
    const link = (
      await db.query('SELECT * FROM guest_links WHERE id=$1 FOR UPDATE', [id])
    ).rows[0];
    assert(link, 404, 'Guest menu link not found.');
    assert(
      link.kind === 'kiosk' || link.table_id,
      409,
      'This table was deleted. Create a new menu link.'
    );
    await db.query(
      'UPDATE guest_links SET token_hash=$1,active=true,updated_at=now() WHERE id=$2',
      [tokenHash(token), id]
    );
    await audit(db, req.user.id, 'guest_link.rotated', 'guest_link', id);
    return (await db.query(`${linkSelect} WHERE l.id=$1`, [id])).rows[0];
  });
  res.json({ ...result, path: `/guest/${token}` });
});
guestStaffRouter.post(
  '/guest-links/:id/deactivate',
  manage,
  async (req, res) => {
    const id = uuid.parse(req.params.id);
    z.object({}).strict().parse(req.body);
    await transaction(async (db) => {
      assert(
        (
          await db.query(
            'UPDATE guest_links SET active=false,updated_at=now() WHERE id=$1 RETURNING id',
            [id]
          )
        ).rowCount,
        404,
        'Guest menu link not found.'
      );
      await audit(db, req.user.id, 'guest_link.deactivated', 'guest_link', id);
    });
    res.json({ ok: true });
  }
);
guestStaffRouter.get('/guest-requests', async (req, res) => {
  const status = z
    .enum(['pending', 'all'])
    .default('pending')
    .parse(req.query.status);
  res.json(
    (
      await pool.query(
        `${requestSelect}${status === 'pending' ? " WHERE r.status='pending'" : ''} ORDER BY r.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`
      )
    ).rows
  );
});
guestStaffRouter.post('/guest-requests/:id/accept', async (req, res) => {
  const id = uuid.parse(req.params.id);
  z.object({}).strict().parse(req.body);
  const result = await transaction(async (db) => {
    const row = (
      await db.query('SELECT * FROM guest_requests WHERE id=$1 FOR UPDATE', [
        id,
      ])
    ).rows[0];
    assert(row, 404, 'Guest request not found.');
    if (row.status === 'accepted')
      return {
        request: await getRequest(db, id),
        order: await getOrder(row.order_id, db),
      };
    assert(
      row.status === 'pending' && row.kind === 'order',
      409,
      'Only a pending order request can be accepted.'
    );
    const link = (
      await db.query('SELECT * FROM guest_links WHERE id=$1 FOR SHARE', [
        row.link_id,
      ])
    ).rows[0];
    assert(
      link?.active,
      409,
      'This guest menu was deactivated. Reject the request or reactivate its link first.'
    );
    assert(
      row.order_type !== 'dine_in' || row.table_id,
      409,
      'The requested table no longer exists. Reject this request.'
    );
    assert(
      Date.now() - new Date(row.created_at).getTime() < 4 * 60 * 60 * 1000,
      409,
      'This request is over four hours old. Ask the guest to submit again.'
    );
    const input = row.items.map((item) => ({
      menuItemId: item.menuItemId,
      variantId: item.variantId || null,
      addOnIds: item.addOnIds || [],
      comboChoices: item.comboChoices || [],
      complimentaryChoices: item.complimentaryChoices || [],
      quantity: item.quantity,
      notes: item.notes,
    }));
    const latest = await quote(db, input, row.order_type, {
      roundOffEnabled: row.quoted_round_off_enabled,
    });
    assert(
      latest.totals.totalCents === row.quoted_total_cents &&
        latest.totals.subtotalCents === row.quoted_subtotal_cents &&
        latest.totals.taxCents === row.quoted_tax_cents &&
        latest.items.every(
          (item, index) =>
            item.unitPriceCents === row.items[index].unitPriceCents
        ),
      409,
      'Menu prices or taxes changed. Reject this request and ask the guest to submit again.'
    );
    const payload = parse(schemas.order, {
      type: row.order_type,
      tableId: row.table_id,
      notes: row.notes,
      discountCents: 0,
      items: input,
      idempotencyKey: row.id,
    });
    const { order } = await createOrder(db, payload, req.user, {
      roundOffEnabled: row.quoted_round_off_enabled,
    });
    assert(
      order.subtotalCents === row.quoted_subtotal_cents &&
        order.taxCents === row.quoted_tax_cents &&
        order.totalCents === row.quoted_total_cents,
      409,
      'Menu prices or taxes changed. Reject this request and ask the guest to submit again.'
    );
    if (row.guest_name || row.guest_phone)
      await db.query(
        'UPDATE orders SET customer_name=$1,customer_phone=$2 WHERE id=$3',
        [row.guest_name || null, row.guest_phone || null, order.id]
      );
    await db.query(
      "UPDATE guest_requests SET status='accepted',order_id=$1,handled_by=$2,updated_at=now() WHERE id=$3",
      [order.id, req.user.id, id]
    );
    await audit(db, req.user.id, 'guest_request.accepted', 'guest_request', id);
    await orderEvent(db, req.user, order.id, 'order.guest_request_accepted', {
      guestRequestId: id,
      source: link.kind,
    });
    return {
      request: await getRequest(db, id),
      order: await getOrder(order.id, db),
    };
  });
  res.json(result);
});
guestStaffRouter.post('/guest-requests/:id/reject', async (req, res) => {
  const id = uuid.parse(req.params.id),
    value = z
      .object({ reason: z.string().trim().min(3).max(500) })
      .strict()
      .parse(req.body);
  const result = await transaction(async (db) => {
    const row = (
      await db.query(
        'SELECT status FROM guest_requests WHERE id=$1 FOR UPDATE',
        [id]
      )
    ).rows[0];
    assert(row, 404, 'Guest request not found.');
    if (row.status === 'rejected') return getRequest(db, id);
    assert(
      row.status === 'pending',
      409,
      'Only a pending request can be rejected.'
    );
    await db.query(
      "UPDATE guest_requests SET status='rejected',reason=$1,handled_by=$2,updated_at=now() WHERE id=$3",
      [value.reason, req.user.id, id]
    );
    await audit(db, req.user.id, 'guest_request.rejected', 'guest_request', id);
    return getRequest(db, id);
  });
  res.json(result);
});
guestStaffRouter.post('/guest-requests/:id/resolve', async (req, res) => {
  const id = uuid.parse(req.params.id);
  z.object({}).strict().parse(req.body);
  const result = await transaction(async (db) => {
    const row = (
      await db.query(
        'SELECT status,kind FROM guest_requests WHERE id=$1 FOR UPDATE',
        [id]
      )
    ).rows[0];
    assert(row, 404, 'Guest request not found.');
    if (row.status === 'resolved') return getRequest(db, id);
    assert(
      row.status === 'pending' && row.kind !== 'order',
      409,
      'Only a pending service call can be marked done.'
    );
    await db.query(
      "UPDATE guest_requests SET status='resolved',handled_by=$1,updated_at=now() WHERE id=$2",
      [req.user.id, id]
    );
    await audit(db, req.user.id, 'guest_request.resolved', 'guest_request', id);
    return getRequest(db, id);
  });
  res.json(result);
});
