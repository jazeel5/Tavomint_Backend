import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import {
  loadMigrationManifest,
  writeRuntimeManifest,
} from '../db/migration-manifest.js';
import { migrate } from '../db/migrate.js';
import { checkDatabaseSchema } from '../db/check.js';
import { maintenanceErrorMessage } from '../db/schema-state.js';

export class DeploymentConfigurationError extends Error {}
export function deploymentMode(env) {
  if (
    env.VERCEL !== '1' ||
    !['production', 'preview', 'development'].includes(env.VERCEL_ENV)
  ) {
    throw new DeploymentConfigurationError(
      'Cannot determine the Vercel deployment environment. Enable Automatically expose System Environment Variables. No database changes were attempted. Use npm run db:check for a manual read-only check.'
    );
  }
  if (!env.DATABASE_URL?.trim()) {
    throw new DeploymentConfigurationError(
      'DATABASE_URL is required for this deployment environment. Configure its database before deploying. No database changes were attempted.'
    );
  }
  return env.VERCEL_ENV === 'production' &&
    (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === 'production')
    ? 'migrate'
    : 'check';
}

export async function runDeploymentSchemaGate({
  env,
  database,
  manifest,
  runMigrations = migrate,
  check = checkDatabaseSchema,
  log = console.log,
}) {
  const mode = deploymentMode(env);
  if (mode === 'migrate') {
    log('Production deployment: applying pending database migrations.');
    await runMigrations({ database, manifest, log });
  } else {
    log(
      'Non-production deployment: checking schema without changing the database.'
    );
  }
  const state = await check(database, manifest);
  log(
    `Deployment schema check passed: ${state.expectedCount} expected migrations verified.`
  );
  return state;
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  let pool;
  try {
    // Check before loading the pool or its local dotenv fallback. A missing or
    // ambiguous Vercel context must never become a production migration.
    deploymentMode(process.env);
    const manifest = await loadMigrationManifest();
    await writeRuntimeManifest(manifest);
    ({ pool } = await import('../src/db/pool.js'));
    await runDeploymentSchemaGate({
      env: process.env,
      database: pool,
      manifest,
    });
  } catch (error) {
    console.error(
      error instanceof DeploymentConfigurationError
        ? error.message
        : maintenanceErrorMessage(error)
    );
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
