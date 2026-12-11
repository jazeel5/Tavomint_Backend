import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig, stateDirectory, agentProfile } from './config.js';
import { assertProfileDirectory } from './profile-state.js';
import { CloudClient, CloudError } from './cloud.js';
import { Journal } from './journal.js';
import { ReceiptRenderer } from './render.js';
import { sendToPrinter } from './transport.js';
import { PrintWorker, SafetyStop } from './worker.js';
import { AgentRuntime, createFileLogger, writeRuntimeFile } from './runtime.js';

if (existsSync('.env')) process.loadEnvFile('.env');
let journal;
let renderer;
let runtime;
let restoreLogging;
let stop = false;
let fatal = false;
const background = process.argv.includes('--background');
const sleepController = new AbortController();
function requestStop() {
  if (stop) return;
  stop = true;
  sleepController.abort();
  console.log('Finishing the current print safely before stopping...');
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, requestStop);
try {
  const config = readConfig();
  journal = await new Journal(config.stateDir, {
    profile: config.profile,
  }).initialize();
  // Only the journal owner writes the rotating log and runtime status.
  if (background) {
    const write = createFileLogger(config.stateDir);
    const original = { log: console.log, error: console.error };
    restoreLogging = () => Object.assign(console, original);
    console.log = console.error = (...args) => {
      try {
        write(...args);
      } catch {
        restoreLogging();
        fatal = true;
        requestStop();
      }
    };
  }
  runtime = new AgentRuntime(config.stateDir, requestStop, () => {
    console.error(
      'Local service status could not be updated. Check disk space and permissions.'
    );
    fatal = true;
    requestStop();
  });
  runtime.start();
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
  const message =
    error.code === 'ELOCKED'
      ? 'Another print service is running. After a crash, wait 60 seconds before restarting.'
      : error.message;
  console.error(message);
  if (background && !restoreLogging && error.code !== 'ELOCKED') {
    try {
      const directory = stateDirectory();
      assertProfileDirectory(directory, agentProfile());
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeRuntimeFile(path.join(directory, 'startup-error.json'), {
        pid: process.pid,
        at: new Date().toISOString(),
        message,
      });
    } catch {
      /* Status.ps1 still reports that startup failed. */
    }
  }
  fatal = true;
} finally {
  try {
    await renderer?.close();
  } finally {
    try {
      runtime?.close(fatal ? 'failed' : 'stopped');
    } finally {
      await journal?.close();
      restoreLogging?.();
    }
  }
  if (fatal) process.exitCode = 1;
}
