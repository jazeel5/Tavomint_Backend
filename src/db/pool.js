import pg from 'pg';
import { config } from '../config/env.js';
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
export async function transaction(fn) {
  const client = await pool.connect();
  let brokenConnection;
  try {
    await client.query('BEGIN');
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
