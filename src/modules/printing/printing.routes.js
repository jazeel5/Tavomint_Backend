import { hasPermission } from '../access/permissions.js';
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { pool, transaction } from '../../db/pool.js';
import { roles } from '../auth/auth.js';
import { id, parse } from '../../shared/validation.js';
import { assert } from '../../shared/domain.js';
import { audit } from '../../shared/audit.js';
import { printConfigSchema, mergePrintConfigUpdate } from './print-config.js';
import { claimPrinterKeysSchema } from '../kitchen/kitchens.js';
import {
  assertPrintPermission,
  getPrintSettings,
  printStatus,
  previewDocument,
  hashToken,
  lockPrintQueue,
  getJob,
  jobColumns,
  enqueuePrint,
  recoverPrintJobs,
  claimPrintJob,
  startPrintJob,
  finishPrintJob,
} from './printing.repository.js';

const kind = z.enum(['kot', 'receipt']);
const reason = z
  .string()
  .trim()
  .min(3, 'Enter a reason with at least 3 characters.')
  .max(300);
const enqueueSchema = z
  .object({
    kind,
    sourceId: id,
    requestKey: id,
    reprintReason: reason.optional(),
  })
  .strict();
const pageNumber = (fallback, max) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().max(max))
    .optional()
    .transform((value) => value ?? fallback);
const agentColumns =
  'id,name,active,printer_keys AS "printerKeys",created_at AS "createdAt",last_seen_at AS "lastSeenAt",revoked_at AS "revokedAt"';
export const printingRouter = Router();

printingRouter.get('/settings', async (req, res) =>
  res.json(await getPrintSettings())
);
printingRouter.get('/status', async (req, res) =>
  res.json(await printStatus())
);
printingRouter.put('/settings', roles('admin'), async (req, res) => {
  // Validate the payload before opening a transaction, then merge only fields
  // introduced after older clients were deployed while holding the config lock.
  parse(printConfigSchema, req.body);
  res.json(
    await transaction(async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('tavomint-print-configuration'))"
      );
      const config = mergePrintConfigUpdate(
        req.body,
        await getPrintSettings(db)
      );
      assert(
        !config.autoPrintKot || (await printStatus(db)).activeAgents > 0,
        409,
        'Connect a restaurant print agent before enabling automatic KOT printing.'
      );
      await db.query(
        'UPDATE print_settings SET config=$1,updated_at=now(),updated_by=$2 WHERE id=true',
        [JSON.stringify(config), req.user.id]
      );
      await audit(
        db,
        req.user.id,
        'printing.settings_updated',
        'print_settings'
      );
      return getPrintSettings(db);
    })
  );
});
printingRouter.get('/agents', roles('admin'), async (req, res) =>
  res.json({
    items: (
      await pool.query(
        `SELECT ${agentColumns} FROM print_agents ORDER BY created_at DESC`
      )
    ).rows,
  })
);
printingRouter.post('/agents', roles('admin'), async (req, res) => {
  const v = parse(
    z.object({ name: z.string().trim().min(1).max(100) }).strict(),
    req.body
  );
  const token = `tav_print_${randomBytes(32).toString('base64url')}`;
  const agent = await transaction(async (db) => {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('tavomint-print-configuration'))"
    );
    assert(
      (await printStatus(db)).activeAgents < 10,
      409,
      'At most 10 active restaurant print agents are supported.'
    );
    const row = (
      await db.query(
        `INSERT INTO print_agents(name,token_hash,created_by) VALUES($1,$2,$3) RETURNING ${agentColumns}`,
        [v.name, hashToken(token), req.user.id]
      )
    ).rows[0];
    await audit(
      db,
      req.user.id,
      'printing.agent_created',
      'print_agent',
      row.id
    );
    return row;
  });
  res.status(201).json({ agent, token });
});
printingRouter.delete('/agents/:id', roles('admin'), async (req, res) => {
  const agentId = parse(id, req.params.id);
  const agent = await transaction(async (db) => {
    await lockPrintQueue(db);
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('tavomint-print-configuration'))"
    );
    const row = (
      await db.query(
        `UPDATE print_agents SET active=false,revoked_at=COALESCE(revoked_at,now()),instance_id=NULL,instance_expires_at=NULL WHERE id=$1 RETURNING ${agentColumns}`,
        [agentId]
      )
    ).rows[0];
    assert(row, 404, 'Print agent not found.');
    await db.query(
      "UPDATE print_jobs SET status='uncertain',last_error='The agent was revoked after printing started. Check the printer before requesting another copy.',updated_at=now() WHERE agent_id=$1 AND status='printing'",
      [agentId]
    );
    await db.query(
      "UPDATE print_jobs SET status='cancelled',last_error='The assigned agent was revoked before printing started.',updated_at=now(),finished_at=now() WHERE agent_id=$1 AND status='claimed'",
      [agentId]
    );
    if ((await printStatus(db)).activeAgents === 0) {
      await db.query(
        "UPDATE print_settings SET config=jsonb_set(config,'{autoPrintKot}','false'::jsonb),updated_at=now(),updated_by=$1 WHERE id=true",
        [req.user.id]
      );
      await db.query(
        "UPDATE print_jobs SET status='cancelled',last_error='No active restaurant print agent remains.',updated_at=now(),finished_at=now() WHERE status='queued'"
      );
    }
    await audit(
      db,
      req.user.id,
      'printing.agent_revoked',
      'print_agent',
      agentId
    );
    return row;
  });
  res.json({ agent });
});
printingRouter.post('/preview', async (req, res) => {
  const v = parse(
    z
      .object({
        kind,
        sourceId: id.optional(),
        config: printConfigSchema.optional(),
      })
      .strict(),
    req.body
  );
  if (v.sourceId || !hasPermission(req.user, 'settings.manage'))
    assertPrintPermission(req.user, v.kind);
  assert(
    (v.sourceId && !v.config) || hasPermission(req.user, 'settings.manage'),
    403,
    'Only administrators can preview custom print settings.'
  );
  const html = await transaction((db) => previewDocument(db, v));
  res.json({ html });
});
printingRouter.get('/jobs', async (req, res) => {
  const v = parse(
    z
      .object({
        page: pageNumber(1, 1000000),
        pageSize: pageNumber(20, 100),
        kind: kind.optional(),
        status: z
          .enum([
            'queued',
            'claimed',
            'printing',
            'sent',
            'failed',
            'uncertain',
            'cancelled',
          ])
          .optional(),
      })
      .strict(),
    req.query
  );
  if (v.kind) assertPrintPermission(req.user, v.kind);
  const result = await transaction(async (db) => {
    await recoverPrintJobs(db);
    const params = [],
      where = [];
    const selectedKind = hasPermission(req.user, 'printing.receipts')
      ? hasPermission(req.user, 'printing.use')
        ? v.kind
        : 'receipt'
      : 'kot';
    if (selectedKind) {
      params.push(selectedKind);
      where.push(`j.kind=$${params.length}`);
    }
    if (v.status) {
      params.push(v.status);
      where.push(`j.status=$${params.length}`);
    }
    const predicate = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = Number(
      (await db.query(`SELECT count(*) FROM print_jobs j ${predicate}`, params))
        .rows[0].count
    );
    params.push(v.pageSize, (v.page - 1) * v.pageSize);
    const items = (
      await db.query(
        `SELECT ${jobColumns} FROM print_jobs j LEFT JOIN print_agents a ON a.id=j.agent_id ${predicate} ORDER BY j.created_at DESC,j.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      )
    ).rows;
    return {
      items,
      total,
      totalPages: Math.ceil(total / v.pageSize),
      page: v.page,
      pageSize: v.pageSize,
    };
  });
  res.json(result);
});
printingRouter.post('/jobs', async (req, res) => {
  const v = parse(enqueueSchema, req.body);
  const result = await transaction((db) => enqueuePrint(db, v, req.user));
  res.status(result.created ? 201 : 200).json({ job: result.job });
});
printingRouter.post('/jobs/:id/retry', async (req, res) => {
  const jobId = parse(id, req.params.id),
    v = parse(z.object({ reason, requestKey: id }).strict(), req.body);
  // Commit recovery before acquiring a source lock for the new copy. Keeping
  // recovered queue rows locked here would invert the amendment lock order.
  await transaction((db) => recoverPrintJobs(db));
  const result = await transaction(async (db) => {
    const job = (
      await db.query('SELECT * FROM print_jobs WHERE id=$1', [jobId])
    ).rows[0];
    assert(job, 404, 'Print job not found.');
    assertPrintPermission(req.user, job.kind);
    assert(
      ['sent', 'failed', 'uncertain', 'cancelled'].includes(job.status),
      409,
      'Wait for the active print job or cancel it before creating another copy.'
    );
    // A retry is a new audited job with the exact original document. Never
    // silently reuse a job that may already have reached a physical printer.
    return enqueuePrint(
      db,
      {
        kind: job.kind,
        sourceId: job.source_id,
        requestKey: v.requestKey,
        reprintReason: v.reason,
      },
      req.user,
      { retryOf: job.id, snapshot: job }
    );
  });
  res.status(result.created ? 201 : 200).json({ job: result.job });
});
printingRouter.post('/jobs/:id/cancel', async (req, res) => {
  const jobId = parse(id, req.params.id);
  parse(z.object({}).strict(), req.body ?? {});
  const result = await transaction(async (db) => {
    await lockPrintQueue(db);
    const job = (
      await db.query('SELECT * FROM print_jobs WHERE id=$1 FOR UPDATE', [jobId])
    ).rows[0];
    assert(job, 404, 'Print job not found.');
    assertPrintPermission(req.user, job.kind);
    assert(
      ['queued', 'claimed', 'cancelled'].includes(job.status),
      409,
      'Printing has started. This job can no longer be cancelled safely.'
    );
    if (job.status !== 'cancelled') {
      await db.query(
        "UPDATE print_jobs SET status='cancelled',last_error='Cancelled by a staff member before printing started.',updated_at=now(),finished_at=now() WHERE id=$1",
        [jobId]
      );
      await audit(db, req.user.id, 'printing.cancelled', 'print_job', jobId);
    }
    return getJob(db, jobId);
  });
  res.json({ job: result });
});

// This router is mounted before browser sessions/CSRF. It accepts only a random,
// revocable machine token and cannot access staff account or order-write APIs.
export const printAgentRouter = Router();
printAgentRouter.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const header = req.get('Authorization') || '';
  assert(
    /^Bearer tav_print_[A-Za-z0-9_-]{43}$/.test(header),
    401,
    'A valid print agent token is required.'
  );
  const token = header.slice(7);
  const agent = (
    await pool.query(
      'SELECT id FROM print_agents WHERE token_hash=$1 AND active',
      [hashToken(token)]
    )
  ).rows[0];
  assert(agent, 401, 'Print agent credentials are invalid or revoked.');
  req.printAgentId = agent.id;
  next();
});
printAgentRouter.post('/claim', async (req, res) => {
  const v = parse(
    z.object({ instanceId: id, printerKeys: claimPrinterKeysSchema }).strict(),
    req.body
  );
  res.json(
    await transaction((db) =>
      claimPrintJob(db, req.printAgentId, v.instanceId, v.printerKeys)
    )
  );
});
printAgentRouter.post('/jobs/:id/start', async (req, res) => {
  const jobId = parse(id, req.params.id),
    v = parse(z.object({ leaseToken: id }).strict(), req.body);
  res.json(
    await transaction((db) =>
      startPrintJob(db, req.printAgentId, jobId, v.leaseToken)
    )
  );
});
printAgentRouter.post('/jobs/:id/result', async (req, res) => {
  const jobId = parse(id, req.params.id),
    v = parse(
      z
        .object({
          leaseToken: id,
          status: z.enum(['sent', 'failed', 'uncertain']),
          error: z.string().trim().max(500).optional(),
        })
        .strict(),
      req.body
    );
  res.json(
    await transaction((db) => finishPrintJob(db, req.printAgentId, jobId, v))
  );
});
printAgentRouter.use((req, res) =>
  res.status(404).json({ error: { message: 'Print agent route not found.' } })
);
