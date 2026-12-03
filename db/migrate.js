import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadMigrationManifest } from './migration-manifest.js';
import {
  compareSchema,
  SchemaMismatchError,
  maintenanceErrorMessage,
} from './schema-state.js';
export async function migrate({ database, manifest, log = console.log } = {}) {
  database ??= (await import('../src/db/pool.js')).pool;
  manifest ??= await loadMigrationManifest();
  compareSchema(manifest, []);
  const client = await database.connect();
  const applied = [];
  let brokenConnection;
  try {
    await client.query('BEGIN');
    // Migrations may build large indexes. Keep the lock timeout, but do not
    // apply the interactive API statement timeout to schema maintenance.
    await client.query('SET LOCAL statement_timeout = 0');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('poss-schema-migration'))"
    );
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const rows = (
      await client.query(
        'SELECT name,checksum FROM schema_migrations ORDER BY name'
      )
    ).rows;
    const state = compareSchema(manifest, rows);
    if (state.mismatched.length) throw new SchemaMismatchError(state);
    const pending = new Set(state.pending);
    for (const { name, sql, checksum } of manifest) {
      if (!pending.has(name)) continue;
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',
        [name, checksum]
      );
      applied.push(name);
    }
    await client.query('COMMIT');
    for (const name of applied) log(`Applied ${name}`);
    return { applied, expectedCount: manifest.length };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      brokenConnection = rollbackError;
    }
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  let pool;
  try {
    ({ pool } = await import('../src/db/pool.js'));
    await migrate({ database: pool });
  } catch (error) {
    console.error(maintenanceErrorMessage(error));
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
