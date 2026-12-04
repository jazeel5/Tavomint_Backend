import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  appendFileSync,
  statSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { format } from 'node:util';
import path from 'node:path';

// These files control this local agent only. They never contain a service key,
// receipt HTML or customer details, and never replace the durable job journal.
export function writeRuntimeFile(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
export function readRuntime(directory) {
  try {
    const value = JSON.parse(
      readFileSync(path.join(directory, 'runtime.json'), 'utf8')
    );
    if (
      !/^[0-9a-f-]{36}$/i.test(value.runId) ||
      !Number.isSafeInteger(value.pid) ||
      value.pid < 1
    )
      throw new Error(
        'Invalid print service status. Keep the journal and inspect the service logs.'
      );
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export function runtimeIsActive(value) {
  if (!value || !['running', 'stopping'].includes(value.status)) return false;
  // A live PID alone is insufficient: Windows can reuse a crashed agent's PID.
  const age = Date.now() - Date.parse(value.heartbeatAt);
  if (!Number.isFinite(age) || age < -5000 || age > 15000) return false;
  return processIsAlive(value.pid);
}
export function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
export function requestRuntimeStop(directory, value) {
  if (!runtimeIsActive(value)) return false;
  // Target a unique run, never a PID. A stale stop request cannot stop a new run
  // or another Node application. The worker finishes its current tick normally.
  writeRuntimeFile(path.join(directory, `stop-${value.runId}.json`), {
    runId: value.runId,
  });
  return true;
}
export class AgentRuntime {
  constructor(directory, onStop, onError) {
    this.directory = directory;
    this.onStop = onStop;
    this.onError = onError;
    this.value = {
      runId: randomUUID(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      status: 'running',
    };
    this.stopPath = path.join(directory, `stop-${this.value.runId}.json`);
  }
  start() {
    // Caller must already own the journal lock before publishing status.
    this.update();
    this.timer = setInterval(() => {
      try {
        if (existsSync(this.stopPath)) {
          unlinkSync(this.stopPath);
          this.value.status = 'stopping';
          this.onStop();
        }
        if (
          this.value.status === 'stopping' ||
          Date.now() - Date.parse(this.value.heartbeatAt) >= 5000
        )
          this.update();
      } catch (error) {
        clearInterval(this.timer);
        this.onError(error);
      }
    }, 1000);
    this.timer.unref();
    return this;
  }
  update(status = this.value.status) {
    this.value.status = status;
    this.value.heartbeatAt = new Date().toISOString();
    writeRuntimeFile(path.join(this.directory, 'runtime.json'), this.value);
  }
  close(status = 'stopped') {
    clearInterval(this.timer);
    this.update(status);
    if (existsSync(this.stopPath)) unlinkSync(this.stopPath);
  }
}

export function createFileLogger(directory, maxBytes = 2 * 1024 * 1024) {
  const file = path.join(directory, 'agent.log');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return (...args) => {
    const line = `${new Date().toISOString()} ${format(...args)}\n`;
    const length = existsSync(file) ? statSync(file).size : 0;
    if (length + Buffer.byteLength(line) > maxBytes) {
      const previous = `${file}.1`;
      if (existsSync(previous)) unlinkSync(previous);
      if (existsSync(file)) renameSync(file, previous);
    }
    appendFileSync(file, line, { mode: 0o600 });
  };
}
