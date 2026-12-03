import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadMigrationManifest } from '../db/migration-manifest.js';
import runtimeManifest from '../src/generated/schema-manifest.js';
import {
  compareSchema,
  inspectSchema,
  SchemaMismatchError,
  maintenanceErrorMessage,
} from '../db/schema-state.js';
import { checkDatabaseSchema } from '../db/check.js';
import { migrate } from '../db/migrate.js';
import {
  deploymentMode,
  runDeploymentSchemaGate,
} from '../scripts/vercel-build.js';

const manifest = [
  {
    name: '001_initial.sql',
    checksum: 'a'.repeat(64),
    sql: 'CREATE TABLE example_one(id integer);',
  },
  {
    name: '002_next.sql',
    checksum: 'b'.repeat(64),
    sql: 'CREATE TABLE example_two(id integer);',
  },
];
const production = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  DATABASE_URL: 'postgresql://test.invalid/unused',
};
function fakeDatabase(applied, { ledger = true, failSql } = {}) {
  const queries = [];
  let released = false;
  return {
    queries,
    get released() {
      return released;
    },
    async connect() {
      return {
        async query(sql) {
          queries.push(sql);
          if (sql === failSql)
            throw Object.assign(new Error('private connection details'), {
              code: '42501',
            });
          if (sql.startsWith('SELECT to_regclass'))
            return { rows: [{ ledger: ledger ? 'schema_migrations' : null }] };
          if (sql.startsWith('SELECT name,checksum')) return { rows: applied };
          return { rows: [] };
        },
        release() {
          released = true;
        },
      };
    },
  };
}

test('runtime manifest includes every versioned SQL file and exact checksum', async () => {
  const records = (await loadMigrationManifest()).map(({ name, checksum }) => ({
    name,
    checksum,
  }));
  assert.deepEqual(
    runtimeManifest,
    records,
    'Run npm run db:manifest after adding a migration.'
  );
  const config = JSON.parse(
    await readFile(new URL('../vercel.json', import.meta.url), 'utf8')
  );
  const pkg = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8')
  );
  assert.equal(config.framework, 'express');
  assert.equal(config.buildCommand, 'npm run vercel-build');
  assert.equal(pkg.scripts['vercel-build'], 'node scripts/vercel-build.js');
});

test('schema verification detects missing old and latest migrations and changed checksums', () => {
  assert.deepEqual(compareSchema(manifest, [manifest[1]]).pending, [
    '001_initial.sql',
  ]);
  assert.deepEqual(compareSchema(manifest, [manifest[0]]).pending, [
    '002_next.sql',
  ]);
  const changed = compareSchema(manifest, [
    { ...manifest[0], checksum: 'c'.repeat(64) },
    manifest[1],
  ]);
  assert.equal(changed.ready, false);
  assert.deepEqual(changed.mismatched, ['001_initial.sql']);
  const ahead = compareSchema(manifest, [
    ...manifest,
    { name: '003_future.sql', checksum: 'd'.repeat(64) },
  ]);
  assert.equal(ahead.ready, true);
  assert.equal(ahead.aheadCount, 1);
  assert.throws(() => compareSchema([], []));
  assert.throws(() => compareSchema([manifest[0], manifest[0]], []));
});

test('missing migration ledger is detected without creating tables or changing data', async () => {
  const db = fakeDatabase([], { ledger: false });
  const client = await db.connect();
  const state = await inspectSchema(client, manifest);
  assert.equal(state.ready, false);
  assert.deepEqual(
    state.pending,
    manifest.map(({ name }) => name)
  );
  assert.equal(db.queries.length, 1);
  assert.ok(db.queries.every((sql) => sql.startsWith('SELECT ')));
});

test('manual schema checks run in a read-only transaction and fail on pending migrations', async () => {
  const db = fakeDatabase([manifest[0]]);
  await assert.rejects(checkDatabaseSchema(db, manifest), SchemaMismatchError);
  assert.equal(
    db.queries[0],
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
  );
  assert.equal(db.queries.at(-1), 'ROLLBACK');
  assert.ok(
    db.queries.every(
      (sql) =>
        sql.startsWith('SELECT ') ||
        sql.startsWith('BEGIN ') ||
        sql === 'ROLLBACK'
    )
  );
  assert.equal(db.released, true);
});

test('only explicitly identified production deployments may run migrations', () => {
  assert.equal(deploymentMode(production), 'migrate');
  assert.equal(
    deploymentMode({ ...production, VERCEL_TARGET_ENV: 'production' }),
    'migrate'
  );
  for (const VERCEL_ENV of ['preview', 'development']) {
    assert.equal(
      deploymentMode({ ...production, VERCEL_ENV, NODE_ENV: 'production' }),
      'check'
    );
    assert.equal(
      deploymentMode({
        ...production,
        VERCEL_ENV,
        VERCEL_TARGET_ENV: 'production',
      }),
      'check'
    );
  }
  assert.equal(
    deploymentMode({ ...production, VERCEL_TARGET_ENV: 'staging' }),
    'check'
  );
  for (const env of [
    {},
    { ...production, VERCEL: undefined },
    { ...production, VERCEL_ENV: undefined },
    { ...production, VERCEL_ENV: 'unknown' },
    { ...production, DATABASE_URL: '' },
  ]) {
    assert.throws(() => deploymentMode(env));
  }
});

test('preview build with pending production schema refuses deployment without calling migration', async () => {
  const calls = [];
  await assert.rejects(
    runDeploymentSchemaGate({
      env: { ...production, VERCEL_ENV: 'preview', NODE_ENV: 'production' },
      database: {},
      manifest,
      runMigrations: async () => calls.push('migrate'),
      check: async () => {
        calls.push('check');
        throw new SchemaMismatchError(compareSchema(manifest, []));
      },
      log: () => {},
    }),
    SchemaMismatchError
  );
  assert.deepEqual(calls, ['check']);
});

test('production build migrates first and only succeeds after complete schema verification', async () => {
  const calls = [];
  await runDeploymentSchemaGate({
    env: production,
    database: {},
    manifest,
    runMigrations: async () => calls.push('migrate'),
    check: async () => {
      calls.push('check');
      return compareSchema(manifest, manifest);
    },
    log: () => {},
  });
  assert.deepEqual(calls, ['migrate', 'check']);
  calls.length = 0;
  await assert.rejects(
    runDeploymentSchemaGate({
      env: production,
      database: {},
      manifest,
      runMigrations: async () => {
        calls.push('migrate');
        throw new Error('failed');
      },
      check: async () => calls.push('check'),
      log: () => {},
    })
  );
  assert.deepEqual(calls, ['migrate']);
});

test('migration checksum mismatch prevents any pending SQL from running', async () => {
  // Even an older pending migration must not run before a later changed one
  // is discovered; only the migration ledger setup and lock can precede this.
  const db = fakeDatabase([{ ...manifest[1], checksum: 'f'.repeat(64) }]);
  const logs = [];
  await assert.rejects(
    migrate({ database: db, manifest, log: (line) => logs.push(line) }),
    SchemaMismatchError
  );
  assert.equal(db.queries.includes(manifest[0].sql), false);
  assert.equal(db.queries.includes('COMMIT'), false);
  assert.equal(db.queries.at(-1), 'ROLLBACK');
  assert.deepEqual(logs, []);
  assert.equal(db.released, true);
});

test('pending migrations are serialized transactionally and logged only after commit', async () => {
  const db = fakeDatabase([manifest[0]]);
  const logs = [];
  const result = await migrate({
    database: db,
    manifest,
    log: (line) => {
      assert.equal(db.queries.at(-1), 'COMMIT');
      logs.push(line);
    },
  });
  assert.deepEqual(result.applied, ['002_next.sql']);
  assert.equal(db.queries.includes(manifest[0].sql), false);
  assert.ok(
    db.queries.findIndex((sql) => sql.includes('pg_advisory_xact_lock')) <
      db.queries.indexOf(manifest[1].sql)
  );
  assert.deepEqual(logs, ['Applied 002_next.sql']);
  const failed = fakeDatabase([], { failSql: manifest[1].sql });
  const failedLogs = [];
  await assert.rejects(
    migrate({
      database: failed,
      manifest,
      log: (line) => failedLogs.push(line),
    })
  );
  assert.equal(failed.queries.at(-1), 'ROLLBACK');
  assert.equal(failed.queries.includes('COMMIT'), false);
  assert.deepEqual(failedLogs, []);
});

test('up-to-date migration run is idempotent and connection errors do not expose credentials', async () => {
  const db = fakeDatabase(manifest);
  const result = await migrate({
    database: db,
    manifest,
    log: () => {
      throw new Error('No migration should be logged.');
    },
  });
  assert.deepEqual(result.applied, []);
  assert.equal(
    db.queries.some((sql) => manifest.some((item) => item.sql === sql)),
    false
  );
  const secret = 'postgresql://private:password@private-host/db';
  for (const error of [
    new Error(secret),
    Object.assign(new Error(secret), { code: 'ECONNREFUSED' }),
    Object.assign(new Error(secret), { code: secret }),
  ]) {
    assert.equal(maintenanceErrorMessage(error).includes(secret), false);
  }
});
