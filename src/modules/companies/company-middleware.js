import { createHash } from 'node:crypto';
import { rawPool, pool } from '../../db/pool.js';
import { assert } from '../../shared/domain.js';
import { companyColumns } from './provision.js';
import { withCompany } from './company-context.js';
import { createSchemaReadiness } from '../../db/readiness.js';
import manifest from '../../generated/schema-manifest.js';

const readiness = new Map();
export function companySummary(company) {
  const { id, name, slug, isDefault } = company;
  return { id, name, slug, isDefault };
}
export async function companyMiddleware(req, res, next) {
  let result;
  const requestPath = req.path.replace(/\/+$/, '').toLowerCase();
  if (
    requestPath.startsWith('/print-agent') ||
    requestPath.startsWith('/guest/')
  ) {
    const printer = requestPath.startsWith('/print-agent');
    const token = printer
      ? req.get('Authorization')?.replace(/^Bearer /, '')
      : req.path.split('/')[2];
    assert(
      typeof token === 'string' &&
        (printer
          ? /^tav_print_[A-Za-z0-9_-]{43}$/
          : /^[A-Za-z0-9_-]{43}$/
        ).test(token),
      printer ? 401 : 404,
      printer ? 'Invalid print service key.' : 'Guest link not found.'
    );
    const hash = createHash('sha256').update(token).digest('hex');
    result = await rawPool.query(
      `SELECT ${companyColumns} FROM tavomint_control.companies WHERE id=(SELECT company_id FROM tavomint_control.public_tokens WHERE kind=$1 AND token_hash=$2) AND active`,
      [printer ? 'printer' : 'guest', hash]
    );
    assert(
      result.rows[0],
      printer ? 401 : 404,
      printer ? 'Invalid print service key.' : 'Guest link not found.'
    );
  } else if (requestPath === '/auth/login') {
    const value = req.body?.companySlug;
    const slug =
      typeof value === 'string'
        ? value.trim().toLowerCase()
        : (value ?? 'main');
    assert(
      typeof slug === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(slug),
      400,
      'Enter a valid company code.'
    );
    result = await rawPool.query(
      `SELECT ${companyColumns} FROM tavomint_control.companies WHERE slug=$1 AND active`,
      [slug]
    );
    assert(
      result.rows[0],
      401,
      'Company code, email or password is incorrect.'
    );
  } else {
    result = req.session?.companyId
      ? await rawPool.query(
          `SELECT ${companyColumns} FROM tavomint_control.companies WHERE id=$1 AND active`,
          [req.session.companyId]
        )
      : await rawPool.query(
          `SELECT ${companyColumns} FROM tavomint_control.companies WHERE is_default AND active`
        );
    assert(result.rows[0], 401, 'This company is unavailable. Sign in again.');
  }
  const company = result.rows[0];
  req.company = company;
  // An old tab must not silently submit its old company's order into a new one.
  if (
    req.session?.userId &&
    !/^\/(auth\/|guest\/|print-agent)/.test(requestPath) &&
    !(requestPath === '/appearance' && req.method === 'GET')
  ) {
    const selected = req.get('X-Company-Id');
    assert(
      (selected || company.isDefault) && (!selected || selected === company.id),
      409,
      'The selected company changed. Reload this page before continuing.'
    );
  }
  await withCompany(company, async () => {
    if (!readiness.has(company.id))
      readiness.set(
        company.id,
        createSchemaReadiness({
          db: pool,
          manifest,
          schema: company.schemaName,
        })
      );
    await readiness.get(company.id)();
    next();
  });
}
