import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
dotenv.config({
  path: fileURLToPath(new URL('../../.env', import.meta.url)),
  quiet: true,
});
export function envInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum}.`
    );
  return value;
}
export const config = {
  databaseUrl: process.env.DATABASE_URL,
  sessionSecret: process.env.SESSION_SECRET,
  port: envInteger('PORT', 4000, 0, 65535),
  host: process.env.HOST || '127.0.0.1',
  production: process.env.NODE_ENV === 'production',
  clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
  trustProxy: process.env.TRUST_PROXY === '1',
  database: {
    poolMax: envInteger('DB_POOL_MAX', 12, 1, 100),
    connectionTimeoutMs: envInteger(
      'DB_CONNECTION_TIMEOUT_MS',
      5000,
      100,
      60000
    ),
    statementTimeoutMs: envInteger(
      'DB_STATEMENT_TIMEOUT_MS',
      15000,
      100,
      300000
    ),
    lockTimeoutMs: envInteger('DB_LOCK_TIMEOUT_MS', 5000, 100, 60000),
    idleTransactionTimeoutMs: envInteger(
      'DB_IDLE_TRANSACTION_TIMEOUT_MS',
      15000,
      1000,
      300000
    ),
  },
};
export function validateConfig() {
  if (process.env.TRUST_PROXY && !['0', '1'].includes(process.env.TRUST_PROXY))
    throw new Error(
      'TRUST_PROXY must be 0 or 1. Enable 1 only behind one trusted reverse proxy.'
    );
  const origin = new URL(config.clientOrigin);
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.origin !== config.clientOrigin
  )
    throw new Error(
      'CLIENT_ORIGIN must be an HTTP(S) origin without a path or trailing slash.'
    );
  if (!config.databaseUrl)
    throw new Error(
      'DATABASE_URL is required in server/.env. Run the setup command.'
    );
  if (!config.sessionSecret || config.sessionSecret.length < 32)
    throw new Error(
      'SESSION_SECRET must contain at least 32 characters. Run the setup command.'
    );
}
