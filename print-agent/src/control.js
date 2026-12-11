import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  readConfig,
  stateDirectory,
  agentProfile,
  startupEntryName,
} from './config.js';
import { assertProfileDirectory } from './profile-state.js';
import {
  readRuntime,
  runtimeIsActive,
  requestRuntimeStop,
  processIsAlive,
} from './runtime.js';

// Called from the agent folder by Start/Status/Stop.ps1. No network requests and
// no printer I/O: status does not claim a job or pretend to confirm paper output.
try {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const directory = stateDirectory();
  const profile = agentProfile();
  assertProfileDirectory(directory, profile);
  const logPath = path.join(directory, 'agent.log');
  const command = process.argv[2];
  const locked = async () =>
    existsSync(directory) && lockfile.check(directory, { stale: 60000 });
  if (command === 'identity') {
    // Safe setup metadata only. Never return the API token or printer config.
    console.log(
      JSON.stringify({
        profile,
        stateDir: directory,
        startupEntry: startupEntryName(),
      })
    );
  } else if (command === 'check') {
    readConfig();
    if (await locked()) {
      console.log(
        'A print service already owns this journal. Do not start a second copy.'
      );
      console.log(
        'Use Status.ps1; stop the old visible version with Ctrl+C before upgrading.'
      );
      console.log('After a crash, wait at least 60 seconds before restarting.');
      process.exitCode = 2;
    }
  } else if (command === 'status') {
    if (profile) console.log(`Print profile: ${profile}.`);
    const value = readRuntime(directory);
    console.log(
      runtimeIsActive(value)
        ? `Print service ${value.status} (PID ${value.pid}).`
        : (await locked())
          ? 'Journal locked: an older service may be running, or a stopped service is still releasing its lock.'
          : `Print service is not running${value?.status === 'failed' ? ' (stopped with an error)' : ''}.`
    );
    console.log(`Logs: ${logPath}`);
    console.log(
      'Check Tavomint Settings for the cloud connection and print queue for job outcomes.'
    );
    if (process.argv.includes('--logs') && existsSync(logPath)) {
      console.log(
        readFileSync(logPath, 'utf8')
          .trimEnd()
          .split('\n')
          .slice(-30)
          .join('\n')
      );
    }
    const startupFile = path.join(directory, 'startup-error.json');
    if (!runtimeIsActive(value) && existsSync(startupFile)) {
      const error = JSON.parse(readFileSync(startupFile, 'utf8'));
      if (!value || error.at > value.startedAt)
        console.log(`Last startup error: ${error.message}`);
    }
  } else if (command === 'stop') {
    const value = readRuntime(directory);
    if (!requestRuntimeStop(directory, value)) {
      if (await locked())
        throw new Error(
          'No responsive background service. For the old visible version press Ctrl+C in its window. Keep the journal; check Status.ps1 -Logs.'
        );
      console.log('Print service is already stopped.');
    } else {
      console.log(
        'Stop requested. Let the current print and its acknowledgement finish.'
      );
      let stopped = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await delay(500);
        const current = readRuntime(directory);
        // A stale heartbeat is not proof that an in-flight print has stopped.
        if (
          current?.runId === value.runId &&
          (['stopped', 'failed'].includes(current.status) ||
            !processIsAlive(value.pid)) &&
          !(await locked())
        ) {
          stopped = true;
          break;
        }
      }
      console.log(
        stopped
          ? 'Print service stopped.'
          : 'Still finishing. Run Status.ps1 again before updating files or restarting.'
      );
    }
  } else if (command === 'wait') {
    const pid = Number(process.argv[3]);
    if (!Number.isSafeInteger(pid) || pid < 1)
      throw new Error('Invalid startup process.');
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = readRuntime(directory);
      if (current?.pid === pid && runtimeIsActive(current)) {
        ready = true;
        break;
      }
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await delay(200);
    }
    if (!ready)
      throw new Error(
        'The print service did not start. Run .\\Status.ps1 -Logs to see the error.'
      );
    console.log(
      'Print service started in the background. You can close this PowerShell window.'
    );
    console.log(`Logs: ${logPath}`);
    console.log(
      'Confirm Connected in Tavomint. Use .\\Stop.ps1 to stop safely.'
    );
  } else {
    throw new Error('Expected identity, check, status, stop or wait.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
