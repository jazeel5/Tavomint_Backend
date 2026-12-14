import { SESSION_IDLE_SECONDS } from './modules/auth/session-policy.js';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { errorHandler } from './middleware/error-handler.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, validateConfig } from './config/env.js';
import { rawPool } from './db/pool.js';
import { companyMiddleware } from './modules/companies/company-middleware.js';
import {
  checkAllCompanySchemas,
  createSchemaReadiness,
} from './db/readiness.js';
import schemaManifest from './generated/schema-manifest.js';
import { apiRouter } from './routes.js';
import { printAgentRouter } from './modules/printing/printing.routes.js';
validateConfig();
const checkSchema = createSchemaReadiness({
  db: rawPool,
  manifest: schemaManifest,
});
export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy ? 1 : false);
app.use(
  helmet({ contentSecurityPolicy: config.production ? undefined : false })
);
app.use(express.json({ limit: '256kb' }));
app.get('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  await checkAllCompanySchemas(rawPool, schemaManifest);
  res.json({ ok: true, database: 'connected', schema: 'ready' });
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
// Validate before session queries, staff endpoints and print-agent requests so
// an outdated database produces one actionable response instead of SQL errors.
app.use('/api', async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  await checkSchema();
  next();
});

const PgSession = connectPgSimple(session);
export const sessionStore = new PgSession({
  pool: rawPool,
  schemaName: 'public',
  tableName: 'sessions',
  ttl: SESSION_IDLE_SECONDS,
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
      maxAge: null,
      path: '/',
    },
  })
);
app.use('/api', companyMiddleware);
app.use('/api/print-agent', printAgentRouter);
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
