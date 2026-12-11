import test from 'node:test';
import assert from 'node:assert/strict';
import { createSchemaReadiness } from '../src/db/readiness.js';
import { SchemaMismatchError } from '../db/schema-state.js';
import { errorHandler } from '../src/middleware/error-handler.js';

const manifest = [{ name: '001_initial.sql', checksum: 'a'.repeat(64) }];
function database(applied = manifest) {
  const db = {
    applied,
    calls: 0,
    async query(sql) {
      db.calls += 1;
      return sql.includes('to_regclass')
        ? { rows: [{ ledger: 'schema_migrations' }] }
        : { rows: db.applied };
    },
  };
  return db;
}

test('schema readiness shares concurrent requests and caches success for 30 seconds', async () => {
  const db = database();
  let now = 0;
  const check = createSchemaReadiness({ db, manifest, now: () => now });
  await Promise.all([check(), check(), check()]);
  assert.equal(db.calls, 2);
  now = 29_999;
  assert.equal((await check()).ready, true);
  assert.equal(db.calls, 2);
  now = 30_000;
  await check();
  assert.equal(db.calls, 4);
});

test('fresh health checks bypass cached readiness and invalidate stale success', async () => {
  const db = database();
  const check = createSchemaReadiness({ db, manifest });
  await check();
  db.applied = [];
  await assert.rejects(check({ fresh: true }), SchemaMismatchError);
  await assert.rejects(check(), SchemaMismatchError);
  assert.equal(db.calls, 6);
});

test('a missing migration recovers on the next request after it is applied', async () => {
  const db = database([]);
  const check = createSchemaReadiness({ db, manifest });
  await assert.rejects(check(), SchemaMismatchError);
  db.applied = manifest;
  assert.equal((await check()).ready, true);
  assert.equal(db.calls, 4);
});

test('database connection failures are not cached or mislabelled as schema mismatches', async () => {
  const db = database();
  const originalQuery = db.query;
  const connectionError = Object.assign(
    new Error('private connection detail'),
    {
      code: 'ECONNREFUSED',
    }
  );
  db.query = async () => {
    throw connectionError;
  };
  const check = createSchemaReadiness({ db, manifest });
  await assert.rejects(check(), (error) => error === connectionError);
  db.query = originalQuery;
  assert.equal((await check()).ready, true);
});

test('schema errors expose a safe actionable 503 without migration details', (t) => {
  t.mock.method(console, 'error', () => {});
  const error = new SchemaMismatchError({
    ready: false,
    expectedCount: 1,
    pending: ['017_kitchen_printer_routing.sql'],
    mismatched: [],
    aheadCount: 0,
  });
  let status;
  let body;
  const res = {
    status(value) {
      status = value;
      return this;
    },
    json(value) {
      body = value;
      return this;
    },
  };
  errorHandler(error, {}, res, () => assert.fail('Unexpected next'));
  assert.equal(status, 503);
  assert.equal(body.error.code, 'DATABASE_UPDATE_REQUIRED');
  assert.match(body.error.message, /finish the deployment/);
  assert.ok(!JSON.stringify(body).includes('017_'));
  assert.ok(!JSON.stringify(body).includes('checksum'));
});

test('health and API routes reject an outdated schema before sessions and recover without restart', async (t) => {
  // This test deliberately uses a fake database and cannot contact a live DB.
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  process.env.SESSION_SECRET =
    'readiness-test-secret-that-is-at-least-32-characters';
  process.env.CLIENT_ORIGIN = 'http://127.0.0.1:5173';
  process.env.NODE_ENV = 'test';
  const [{ app, sessionStore }, { pool, rawPool }, { default: expected }] =
    await Promise.all([
      import('../src/app.js'),
      import('../src/db/pool.js'),
      import('../src/generated/schema-manifest.js'),
    ]);
  t.mock.method(console, 'error', () => {});
  let applied = expected.slice(0, -1);
  const query = async (sql) => {
    if (sql.includes('AS registry'))
      return { rows: [{ registry: 'tavomint_control.companies' }] };
    if (sql.includes('to_regclass'))
      return { rows: [{ ledger: 'schema_migrations' }] };
    if (sql.includes('FROM public.schema_migrations')) return { rows: applied };
    if (sql.startsWith('SELECT schema_name'))
      return { rows: [{ schema_name: 'public' }] };
    if (sql.includes('FROM tavomint_control.companies'))
      return {
        rows: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Test restaurant',
            slug: 'main',
            schemaName: 'public',
            isDefault: true,
            active: true,
          },
        ],
      };
    assert.fail(`Unexpected database query: ${sql}`);
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(rawPool, 'query', query);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
    sessionStore.close();
    await pool.end();
  });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const path of [
    '/health',
    '/auth/csrf',
    '/bootstrap',
    '/orders',
    '/reports',
  ]) {
    const response = await fetch(`${origin}/api${path}`);
    assert.equal(response.status, 503, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(
      (await response.json()).error.code,
      'DATABASE_UPDATE_REQUIRED'
    );
  }
  const agentResponse = await fetch(`${origin}/api/print-agent/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(agentResponse.status, 503);
  applied = expected;
  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true,
    database: 'connected',
    schema: 'ready',
  });
  // Readiness must never bypass the ordinary authentication boundary.
  for (const path of ['/bootstrap', '/orders', '/reports']) {
    const response = await fetch(`${origin}/api${path}`);
    assert.equal(response.status, 401, path);
  }
});
