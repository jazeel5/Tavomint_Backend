import { app, sessionStore } from './app.js';
import { pool } from './db/pool.js';
import { config } from './config/env.js';
const server = app.listen(config.port, config.host, () =>
  console.log(`Tavomint API listening at http://${config.host}:${config.port}`)
);
server.on('error', (error) => {
  console.error('Unable to start server:', error.code || error.message);
  process.exitCode = 1;
  sessionStore.close();
  pool.end();
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close(async () => {
    sessionStore.close();
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
