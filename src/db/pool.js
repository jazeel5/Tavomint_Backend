import pg from 'pg';
import { config } from '../config/env.js';
import { staffRequestContext, resetLock } from './request-context.js';
import { assert } from '../shared/domain.js';
if (!config.databaseUrl)
  throw new Error(
    'DATABASE_URL is required. Configure server/.env before accessing the database.'
  );
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.database.poolMax,
  connectionTimeoutMillis: config.database.connectionTimeoutMs,
  idleTimeoutMillis: 30000,
  statement_timeout: config.database.statementTimeoutMs,
  lock_timeout: config.database.lockTimeoutMs,
  idle_in_transaction_session_timeout: config.database.idleTransactionTimeoutMs,
  application_name: 'tavomint',
});
pool.on('error', (error) =>
  console.error('Database connection error:', error.code || 'unknown')
);
export const readTransaction = (fn) => transaction(fn, { readOnly: true });
export async function transaction(
  fn,
  { dataReset = false, readOnly = false, accessChange = false } = {}
) {
  const client = await pool.connect();
  let brokenConnection;
  try {
    await client.query(
      readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN'
    );
    await client.query(
      `SELECT ${dataReset ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtextextended($1,0))`,
      [resetLock]
    );
    const context = staffRequestContext.getStore();
    if (context) {
      await client.query(
        `SELECT ${accessChange ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtext('tavomint-access-control'))`
      );
      const { rows } = await client.query(
        'SELECT active,session_version FROM users WHERE id=$1',
        [context.userId]
      );
      assert(
        rows[0]?.active && rows[0].session_version === context.sessionVersion,
        401,
        'Your session expired. Please sign in again.'
      );
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // Discard a broken client without hiding the original operation error.
      brokenConnection = rollbackError;
    }
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}
