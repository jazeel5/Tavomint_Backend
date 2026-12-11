import bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { rawPool } from '../../db/pool.js';
import { installCompanyTokenTriggers, schemaFor } from './company-context.js';
import migrations from '../../generated/company-migrations.js';
import schemaManifest from '../../generated/schema-manifest.js';
import { assert } from '../../shared/domain.js';

export const companyColumns = `id,name,slug,schema_name AS "schemaName",is_default AS "isDefault",active,created_at AS "createdAt"`;
export function publicCompany(company) {
  const { schemaName, ...visible } = company;
  return visible;
}
const identifier = (value) => `"${value.replaceAll('"', '""')}"`;

async function provisionTransaction(database, fn) {
  const db = await database.connect();
  let brokenConnection;
  try {
    await db.query('BEGIN');
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('tavomint-company-provision'))"
    );
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      brokenConnection = rollbackError;
    }
    throw error;
  } finally {
    db.release(brokenConnection);
  }
}

async function currentOwner(db, owner) {
  assert(owner?.id, 403, 'Only the business owner can manage companies.');
  const row = (
    await db.query(
      'SELECT id,name,email,password_hash,session_version,role,active FROM public.users WHERE id=$1 FOR SHARE',
      [owner.id]
    )
  ).rows[0];
  assert(
    row?.active && row.role === 'admin',
    403,
    'Only the business owner can manage companies.'
  );
  assert(
    row.session_version === owner.session_version,
    401,
    'Your session expired. Please sign in again.'
  );
  return row;
}

async function setCompanySchema(db, company) {
  await db.query("SELECT set_config('search_path',$1,true)", [
    `${identifier(schemaFor(company))}, pg_catalog`,
  ]);
}

async function addOwnerMembership(db, company, owner, passwordHash) {
  await setCompanySchema(db, company);
  const existing = (
    await db.query(
      `SELECT u.id,u.name,u.email,u.role,u.active,u.session_version
       FROM tavomint_control.owner_memberships m JOIN users u ON u.id=m.local_user_id
       WHERE m.owner_user_id=$1 AND m.company_id=$2`,
      [owner.id, company.id]
    )
  ).rows[0];
  if (existing) {
    assert(
      existing.active && existing.role === 'admin',
      403,
      'Your company administrator account is unavailable.'
    );
    return existing;
  }
  let localUser;
  if (company.isDefault) localUser = owner;
  else {
    assert(
      !(await db.query('SELECT 1 FROM users WHERE email=$1', [owner.email]))
        .rowCount,
      409,
      'This company already has a staff login with the owner email. Change that staff email before connecting this owner.'
    );
    localUser = (
      await db.query(
        `INSERT INTO users(id,name,email,password_hash,role,active)
         VALUES($1,$2,$3,$4,'admin',true)
         RETURNING id,name,email,role,active,session_version`,
        [randomUUID(), owner.name, owner.email, passwordHash]
      )
    ).rows[0];
  }
  await db.query(
    `INSERT INTO tavomint_control.owner_memberships(owner_user_id,company_id,local_user_id)
     VALUES($1,$2,$3)`,
    [owner.id, company.id, localUser.id]
  );
  // An owner login is not automatically an employee: creating an employee here
  // would start automatic attendance and duplicate payroll across companies.
  return localUser;
}

export async function ensureOwnerMembership(
  company,
  owner,
  { database = rawPool } = {}
) {
  // This password is never returned or stored outside the hash. The owner uses
  // the verified primary-company identity when switching companies.
  const passwordHash = await bcrypt.hash(randomBytes(48).toString('hex'), 12);
  return provisionTransaction(database, async (db) => {
    const verifiedOwner = await currentOwner(db, owner);
    const currentCompany = (
      await db.query(
        `SELECT ${companyColumns} FROM tavomint_control.companies WHERE id=$1 AND active FOR SHARE`,
        [company.id]
      )
    ).rows[0];
    assert(currentCompany, 404, 'Company not found.');
    return addOwnerMembership(db, currentCompany, verifiedOwner, passwordHash);
  });
}

export async function provisionCompany(
  input,
  owner,
  {
    database = rawPool,
    businessMigrations = migrations,
    manifest = schemaManifest,
    installTokens = installCompanyTokenTriggers,
  } = {}
) {
  const passwordHash = await bcrypt.hash(randomBytes(48).toString('hex'), 12);
  return provisionTransaction(database, async (db) => {
    const verifiedOwner = await currentOwner(db, owner);
    const applied = (
      await db.query(
        'SELECT name,checksum FROM public.schema_migrations ORDER BY name'
      )
    ).rows;
    const expectedLedger = manifest
      .map(({ name, checksum }) => ({ name, checksum }))
      .sort((a, b) => a.name.localeCompare(b.name));
    assert(
      JSON.stringify(applied) === JSON.stringify(expectedLedger),
      503,
      'Company setup requires the current backend release. Refresh after deployment finishes.'
    );
    assert(
      Number(
        (
          await db.query(
            'SELECT count(*)::integer AS count FROM tavomint_control.companies'
          )
        ).rows[0].count
      ) < 25,
      409,
      'This workspace supports up to 25 companies.'
    );
    assert(
      !(
        await db.query(
          'SELECT 1 FROM tavomint_control.companies WHERE slug=$1',
          [input.slug]
        )
      ).rowCount,
      409,
      'This company code already exists. Close this dialog and refresh Companies to open it, or use a different code for a different company.'
    );
    const companyId = randomUUID();
    const company = (
      await db.query(
        `INSERT INTO tavomint_control.companies(id,name,slug,schema_name,is_default,active,created_by)
         VALUES($1,$2,$3,$4,false,true,$5) RETURNING ${companyColumns}`,
        [
          companyId,
          input.name,
          input.slug,
          `company_${companyId.replaceAll('-', '')}`,
          verifiedOwner.id,
        ]
      )
    ).rows[0];
    await db.query(`CREATE SCHEMA ${identifier(schemaFor(company))}`);
    await setCompanySchema(db, company);
    await db.query('SET LOCAL statement_timeout = 0');
    await db.query(
      'CREATE TABLE schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const expected = new Map(manifest.map((entry) => [entry.name, entry]));
    assert(
      businessMigrations.length > 0 &&
        JSON.stringify(businessMigrations.map((entry) => entry.name)) ===
          JSON.stringify(
            manifest
              .filter((entry) => entry.name !== '027_companies.sql')
              .map((entry) => entry.name)
          ),
      503,
      'Company setup is not ready for this release. Redeploy the backend.'
    );
    for (const migration of businessMigrations) {
      assert(
        expected.get(migration.name)?.checksum === migration.checksum &&
          typeof migration.sql === 'string' &&
          migration.sql.trim(),
        503,
        'Company setup is not ready for this release. Redeploy the backend.'
      );
      await db.query(migration.sql);
    }
    // Control-plane migrations already exist in the shared schema. Record the
    // complete compatible release without replaying its global DDL per company.
    for (const migration of manifest) {
      await db.query(
        'INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',
        [migration.name, migration.checksum]
      );
    }
    await db.query(
      'INSERT INTO settings(restaurant_name,tax_rate_bps) VALUES($1,500)',
      [input.name]
    );
    await addOwnerMembership(db, company, verifiedOwner, passwordHash);
    await installTokens(db);
    await db.query(
      `INSERT INTO public.audit_log(actor_id,action,entity_type,entity_id)
       VALUES($1,'company.created','company',$2)`,
      [verifiedOwner.id, company.id]
    );
    return company;
  });
}
