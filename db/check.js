import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadMigrationManifest } from './migration-manifest.js';
import {
  checkAllCompanySchemas,
  maintenanceErrorMessage,
} from './schema-state.js';

export async function checkDatabaseSchema(pool, manifest) {
  const client = await pool.connect();
  let brokenConnection;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const state = await checkAllCompanySchemas(client, manifest);
    await client.query('COMMIT');
    return state;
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
    const manifest = await loadMigrationManifest();
    ({ pool } = await import('../src/db/pool.js'));
    const state = await checkDatabaseSchema(pool, manifest);
    console.log(
      `Database schema ready: ${state.expectedCount} expected migrations verified in ${state.companyCount} companies. No changes made.`
    );
  } catch (error) {
    console.error(maintenanceErrorMessage(error));
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
