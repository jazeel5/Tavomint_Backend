import pg from 'pg';
import {
  companyContext,
  schemaFor,
} from '../modules/companies/company-context.js';
import { config } from '../config/env.js';
import { staffRequestContext, resetLock } from './request-context.js';
import { assert } from '../shared/domain.js';
if (!config.databaseUrl)
  throw new Error(
    'DATABASE_URL is required. Configure server/.env before accessing the database.'
  );
export const rawPool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.database.poolMax,
  connectionTimeoutMillis: config.database.connectionTimeoutMs,
  idleTimeoutMillis: 30000,
  statement_timeout: config.database.statementTimeoutMs,
  lock_timeout: config.database.lockTimeoutMs,
  idle_in_transaction_session_timeout: config.database.idleTransactionTimeoutMs,
  application_name: 'tavomint',
});
rawPool.on('error', (error) =>
  console.error('Database connection error:', error.code || 'unknown')
);
// Each company query runs with a transaction-local search path.
// No public fallback: a missing company table must fail closed.
export const pool = {
  async connect() {
    const company = companyContext.getStore();
    const schema = company ? schemaFor(company) : null;
    const client = await rawPool.connect();
    if (!company) return client;
    let inTransaction = false;
    const setScope = () =>
      client.query(`SET LOCAL search_path TO "${schema}", pg_catalog`);
    return {
      async query(...args) {
        const text =
          typeof args[0] === 'string' ? args[0] : args[0]?.text || '';
        if (/^\s*(BEGIN|START TRANSACTION)\b/i.test(text)) {
          const result = await client.query(...args);
          inTransaction = true;
          await setScope();
          return result;
        }
        if (inTransaction) {
          const result = await client.query(...args);
          if (/^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i.test(text))
            inTransaction = false;
          return result;
        }
        // SET LOCAL and the query share one transaction, including when Neon
        // uses a transaction-mode pooler. Session SET is not safe there.
        await client.query('BEGIN');
        inTransaction = true;
        try {
          await setScope();
          const result = await client.query(...args);
          await client.query('COMMIT');
          inTransaction = false;
          return result;
        } catch (error) {
          try {
            await client.query('ROLLBACK');
            inTransaction = false;
          } catch {
            /* release discards the broken transaction below */
          }
          throw error;
        }
      },
      async release(error) {
        if (error) return client.release(error);
        try {
          if (inTransaction) await client.query('ROLLBACK');
          client.release();
        } catch (resetError) {
          client.release(resetError);
        }
      },
    };
  },
  async query(...args) {
    if (!companyContext.getStore()) return rawPool.query(...args);
    const client = await pool.connect();
    try {
      return await client.query(...args);
    } finally {
      await client.release();
    }
  },
  end: () => rawPool.end(),
};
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
      if (context.ownerId) {
        const owner = (
          await client.query(
            'SELECT active,role,session_version FROM public.users WHERE id=$1',
            [context.ownerId]
          )
        ).rows[0];
        assert(
          owner?.active &&
            owner.role === 'admin' &&
            owner.session_version === context.ownerVersion,
          401,
          'Your owner session expired. Sign in again.'
        );
      }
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
    await client.release(brokenConnection);
  }
}
