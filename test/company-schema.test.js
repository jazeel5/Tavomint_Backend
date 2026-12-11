import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inspectSchema,
  checkAllCompanySchemas,
  SchemaMismatchError,
} from '../db/schema-state.js';
import { migrate } from '../db/migrate.js';
import { createSchemaReadiness } from '../src/db/readiness.js';

const companyA = 'company_' + 'a'.repeat(32);
const companyB = 'company_' + 'b'.repeat(32);
const manifest = [
  {
    name: '001_initial.sql',
    checksum: 'a'.repeat(64),
    sql: 'CREATE TABLE business_one(id integer)',
  },
  {
    name: '027_companies.sql',
    checksum: 'b'.repeat(64),
    sql: 'CREATE SCHEMA shared_control',
  },
  {
    name: '028_future.sql',
    checksum: 'c'.repeat(64),
    sql: 'ALTER TABLE business_one ADD COLUMN extra text',
  },
];
function database({ ledgers, active = [companyA], fail } = {}) {
  const queries = [];
  let schema = 'public',
    released = false;
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params, schema });
      if (fail?.({ sql, params, schema }))
        throw new Error('Test migration failure');
      if (sql.startsWith('SET LOCAL search_path'))
        schema = sql.match(/TO ([a-z0-9_]+)/)[1];
      if (sql.includes('AS registry'))
        return { rows: [{ registry: 'tavomint_control.companies' }] };
      if (sql.includes('AS ledger'))
        return {
          rows: [
            { ledger: ledgers[params[0].split('.')[0]] ? params[0] : null },
          ],
        };
      if (sql.startsWith('SELECT schema_name'))
        return { rows: active.map((schema_name) => ({ schema_name })) };
      if (sql.startsWith('SELECT name,checksum'))
        return { rows: ledgers[sql.match(/FROM ([a-z0-9_]+)/)[1]] || [] };
      return { rows: [] };
    },
    release() {
      released = true;
    },
  };
  return {
    ...client,
    queries,
    connect: async () => client,
    get released() {
      return released;
    },
  };
}

test('tenant inspection cannot fall back to a ready public migration ledger', async () => {
  const db = database({ ledgers: { public: manifest } });
  const result = await inspectSchema(db, manifest, { schema: companyA });
  assert.equal(result.ready, false);
  assert.equal(result.pending.length, manifest.length);
  assert.equal(db.queries.length, 1);
  assert.deepEqual(db.queries[0].params, [`${companyA}.schema_migrations`]);
  await assert.rejects(
    inspectSchema(db, manifest, { schema: 'public; DROP SCHEMA public' }),
    /Invalid company schema/
  );
  assert.equal(db.queries.length, 1);
});

test('global schema checks reject any active company with missing or changed migrations', async () => {
  const ledgers = {
    public: manifest,
    [companyA]: manifest,
    [companyB]: manifest.slice(0, -1),
  };
  const db = database({ ledgers, active: [companyA, companyB] });
  await assert.rejects(
    checkAllCompanySchemas(db, manifest),
    (error) => error instanceof SchemaMismatchError && error.schema === companyB
  );
  ledgers[companyB] = manifest;
  assert.equal((await checkAllCompanySchemas(db, manifest)).companyCount, 3);
  ledgers[companyA] = manifest.map((m) =>
    m.name === '001_initial.sql' ? { ...m, checksum: 'f'.repeat(64) } : m
  );
  await assert.rejects(
    checkAllCompanySchemas(db, manifest),
    (error) => error instanceof SchemaMismatchError && error.schema === companyA
  );
});

test('readiness caches are scoped to a company and failed tenant checks recover independently', async () => {
  const ledgers = { public: manifest, [companyA]: manifest.slice(0, -1) };
  const db = database({ ledgers });
  const primary = createSchemaReadiness({ db, manifest });
  const tenant = createSchemaReadiness({ db, manifest, schema: companyA });
  assert.equal((await primary()).ready, true);
  await assert.rejects(tenant(), SchemaMismatchError);
  ledgers[companyA] = manifest;
  assert.equal((await tenant()).ready, true);
  assert.equal((await primary()).ready, true);
  assert.equal(db.queries.length, 6);
});

test('deploy migrates all active company schemas and records control compatibility without replaying shared DDL', async () => {
  const db = database({
    ledgers: { public: manifest.slice(0, 2), [companyA]: manifest.slice(0, 1) },
  });
  const logs = [];
  const result = await migrate({
    database: db,
    manifest,
    log: (line) => {
      assert.equal(db.queries.at(-1).sql, 'COMMIT');
      logs.push(line);
    },
  });
  assert.deepEqual(result.applied, ['028_future.sql']);
  assert.deepEqual(result.companyApplied, [
    { schema: companyA, applied: ['027_companies.sql', '028_future.sql'] },
  ]);
  assert.equal(result.companyCount, 2);
  assert.equal(db.queries.filter((q) => q.sql === manifest[1].sql).length, 0);
  assert.deepEqual(
    db.queries.filter((q) => q.sql === manifest[2].sql).map((q) => q.schema),
    ['public', companyA]
  );
  assert.ok(
    db.queries.some(
      (q) =>
        q.schema === companyA &&
        q.sql.startsWith('INSERT INTO') &&
        q.params[0] === '027_companies.sql'
    )
  );
  assert.equal(logs.length, 3);
  assert.equal(db.released, true);
  assert.ok(
    db.queries.findIndex((q) => q.sql.includes('tavomint-company-provision')) <
      db.queries.findIndex((q) => q.sql === manifest[2].sql)
  );
});

test('a migration error in one company rolls back the complete deployment without success logs', async () => {
  const db = database({
    ledgers: {
      public: manifest.slice(0, 2),
      [companyA]: manifest.slice(0, 2),
      [companyB]: manifest.slice(0, 2),
    },
    active: [companyA, companyB],
    fail: ({ sql, schema }) => schema === companyB && sql === manifest[2].sql,
  });
  const logs = [];
  await assert.rejects(
    migrate({ database: db, manifest, log: (line) => logs.push(line) }),
    /Test migration failure/
  );
  assert.equal(db.queries.at(-1).sql, 'ROLLBACK');
  assert.ok(!db.queries.some((q) => q.sql === 'COMMIT'));
  assert.deepEqual(logs, []);
  assert.equal(db.released, true);
});
