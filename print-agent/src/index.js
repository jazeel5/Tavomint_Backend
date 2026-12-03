import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig } from './config.js';
import { CloudClient, CloudError } from './cloud.js';
import { Journal } from './journal.js';
import { ReceiptRenderer } from './render.js';
import { sendToPrinter } from './transport.js';
import { PrintWorker, SafetyStop } from './worker.js';

if (existsSync('.env')) process.loadEnvFile('.env');
let journal;
let renderer;
let stop = false;
let fatal = false;
const sleepController = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    stop = true;
    sleepController.abort();
    console.log('Finishing the current print safely before stopping…');
  });
try {
  const config = readConfig();
  journal = await new Journal(config.stateDir).initialize();
  renderer = new ReceiptRenderer();
  const worker = new PrintWorker({
    cloud: new CloudClient(config),
    journal,
    renderer,
    send: sendToPrinter,
    printers: config.printers,
  });
  console.log(
    'Tavomint print service is running. Keep this PC awake and connected to the restaurant LAN.'
  );
  console.log(
    `Configured printers: ${Object.entries(config.printers)
      .map(([key, printer]) => `${key} (${printer.host}:${printer.port})`)
      .join(', ')}.`
  );
  let failures = 0;
  while (!stop) {
    let wait = config.pollMs;
    try {
      if (await worker.tick()) wait = 250;
      failures = 0;
    } catch (error) {
      if (
        error instanceof SafetyStop ||
        (error instanceof CloudError &&
          [400, 401, 403, 404, 409, 410, 422].includes(error.status)) ||
        ['EACCES', 'EPERM', 'ENOSPC', 'EIO'].includes(error.code)
      ) {
        console.error(
          error instanceof SafetyStop
            ? error.message
            : 'Printing paused: key, lease or local journal needs administrator attention. Check Settings → Printers and the local service configuration.'
        );
        fatal = true;
        break;
      }
      failures++;
      wait = Math.min(60000, 5000 * 2 ** Math.min(failures - 1, 4));
      console.error(
        'Print service temporarily unavailable. Pending outcomes are preserved; retrying the connection.'
      );
    }
    if (!stop)
      await delay(wait + Math.floor(Math.random() * 500), undefined, {
        signal: sleepController.signal,
      }).catch(() => {});
  }
} catch (error) {
  // Configuration validation messages contain variable names, never secret values.
  console.error(
    error.code === 'ELOCKED'
      ? 'Another print service is running. After a crash, wait 60 seconds before restarting.'
      : error.message
  );
  fatal = true;
} finally {
  await renderer?.close();
  await journal?.close();
  if (fatal) process.exitCode = 1;
}
