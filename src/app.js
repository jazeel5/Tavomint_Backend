import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { errorHandler } from './middleware/error-handler.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, validateConfig } from './config/env.js';
import { pool } from './db/pool.js';
import { apiRouter } from './routes.js';
import { printAgentRouter } from './modules/printing/printing.routes.js';
validateConfig();
export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.use(
  helmet({ contentSecurityPolicy: config.production ? undefined : false })
);
app.use(express.json({ limit: '256kb' }));
app.get('/api/health', async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, database: 'connected' });
});
app.use(
  '/api',
  rateLimit({
    windowMs: 60 * 1000,
    limit: 1500,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { message: 'Too many requests. Try again shortly.' } },
  })
);
app.use('/api/print-agent', printAgentRouter);
const PgSession = connectPgSimple(session);
export const sessionStore = new PgSession({
  pool,
  tableName: 'sessions',
  createTableIfMissing: false,
  pruneSessionInterval: 60 * 15,
  errorLog: (error) =>
    console.error('Session store error:', error.code || 'unknown'),
});
app.use(
  '/api',
  session({
    name: 'poss.sid',
    store: sessionStore,
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      secure: config.production,
      sameSite: 'lax',
      maxAge: 12 * 60 * 60 * 1000,
      path: '/',
    },
  })
);
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/api', apiRouter);
const clientDir = fileURLToPath(new URL('../../client/dist/', import.meta.url));
if (existsSync(`${clientDir}/index.html`)) {
  // Only fingerprinted build assets are cached long term. HTML must revalidate.
  app.use(
    '/assets',
    express.static(`${clientDir}/assets`, {
      immutable: true,
      maxAge: '1y',
      fallthrough: false,
    })
  );
  app.use(express.static(clientDir, { index: false }));
  app.get('/{*path}', (req, res) =>
    res.set('Cache-Control', 'no-cache').sendFile(`${clientDir}/index.html`)
  );
}
app.use(errorHandler);
export default app;
