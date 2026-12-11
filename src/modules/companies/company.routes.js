import { Router } from 'express';
import { z } from 'zod';
import { rawPool, pool } from '../../db/pool.js';
import { withCompany } from './company-context.js';
import { reportDates } from '../cash/cash.routes.js';
import { assert } from '../../shared/domain.js';
import { id, parse } from '../../shared/validation.js';
import {
  companyColumns,
  ensureOwnerMembership,
  provisionCompany,
  publicCompany,
} from './provision.js';

export const companyRouter = Router();
companyRouter.use((req, res, next) => {
  assert(
    req.user?.isOwner && req.owner,
    403,
    'Only the business owner can manage companies.'
  );
  next();
});

export const createCompanySchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    slug: z
      .string()
      .trim()
      .min(3)
      .max(40)
      .regex(
        /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
        'Use lowercase letters, numbers and single hyphens for the company address.'
      ),
  })
  .strict();

const listCompanies = async () =>
  (
    await rawPool.query(
      `SELECT ${companyColumns} FROM tavomint_control.companies WHERE active ORDER BY is_default DESC,name,id`
    )
  ).rows;

companyRouter.get('/', async (req, res) => {
  res.json({
    companies: (await listCompanies()).map(publicCompany),
    selectedCompanyId: req.company.id,
  });
});

companyRouter.post('/', async (req, res) => {
  const input = parse(createCompanySchema, req.body);
  const company = await provisionCompany(input, req.owner);
  res.status(201).json({ company: publicCompany(company) });
});

const metricKeys = [
  'paidBills',
  'paidSalesCents',
  'settledBills',
  'settledSalesCents',
  'refundsCount',
  'refundsCents',
  'netSalesCents',
  'activeOrders',
  'openKots',
  'queuedPrintJobs',
  'onlinePrintAgents',
];
export function combineCompanyMetrics(companies) {
  return Object.fromEntries(
    metricKeys.map((key) => [
      key,
      companies.reduce((sum, company) => sum + Number(company[key] || 0), 0),
    ])
  );
}

export async function companyMetrics(db, { from, to }) {
  const row = (
    await db.query(
      `WITH period_orders AS (
         SELECT * FROM orders
         WHERE settled_at>=($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND settled_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND status='completed' AND payment_status IN ('paid','refunded')
       ), period_refunds AS (
         SELECT total_cents FROM orders WHERE payment_status='refunded'
           AND refunded_at>=($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')
           AND refunded_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Kolkata')
       )
       SELECT
         count(*) FILTER(WHERE payment_status='paid')::integer AS "paidBills",
         COALESCE(sum(total_cents) FILTER(WHERE payment_status='paid'),0)::float8 AS "paidSalesCents",
         count(*)::integer AS "settledBills",
         COALESCE(sum(total_cents),0)::float8 AS "settledSalesCents",
         (SELECT count(*)::integer FROM period_refunds) AS "refundsCount",
         (SELECT COALESCE(sum(total_cents),0)::float8 FROM period_refunds) AS "refundsCents",
         (SELECT count(*)::integer FROM orders WHERE status IN ('open','preparing','ready')) AS "activeOrders",
         (SELECT count(*)::integer FROM kot_tickets WHERE status IN ('open','preparing','ready')) AS "openKots",
         (SELECT count(*)::integer FROM print_jobs WHERE status IN ('queued','claimed','printing')) AS "queuedPrintJobs",
         (SELECT count(*)::integer FROM print_agents WHERE active AND last_seen_at>now()-interval '120 seconds') AS "onlinePrintAgents"
       FROM period_orders`,
      [from, to]
    )
  ).rows[0];
  return {
    ...row,
    netSalesCents: Number(row.settledSalesCents) - Number(row.refundsCents),
  };
}

companyRouter.get('/overview', async (req, res) => {
  const dates = reportDates(
    z
      .object({ from: z.string().optional(), to: z.string().optional() })
      .strict()
      .parse(req.query)
  );
  const companies = [];
  // Bounded, sequential reads avoid opening a connection per company at once
  // on a serverless database. Each statement is isolated to its own company.
  for (const company of await listCompanies()) {
    const metrics = await withCompany(company, () =>
      companyMetrics(pool, dates)
    );
    companies.push({ company: publicCompany(company), ...metrics });
  }
  res.json({
    ...dates,
    timeZone: 'Asia/Kolkata',
    companies,
    totals: combineCompanyMetrics(companies),
  });
});

companyRouter.post('/:id/select', async (req, res) => {
  const companyId = parse(id, req.params.id);
  parse(z.object({}).strict(), req.body || {});
  const company = (
    await rawPool.query(
      `SELECT ${companyColumns} FROM tavomint_control.companies WHERE id=$1 AND active`,
      [companyId]
    )
  ).rows[0];
  assert(company, 404, 'Company not found.');
  const localUser = await ensureOwnerMembership(company, req.owner);
  req.session.companyId = company.id;
  req.session.userId = localUser.id;
  req.session.sessionVersion = localUser.session_version;
  req.session.ownerUserId = req.owner.id;
  req.session.ownerSessionVersion = req.owner.session_version;
  await new Promise((resolve, reject) => {
    req.session.save((error) => (error ? reject(error) : resolve()));
  });
  res.json({ company: publicCompany(company) });
});
