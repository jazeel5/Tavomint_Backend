import { mkdir, open, readFile, rename, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { assertProfileDirectory } from './profile-state.js';

// Each transition is fsynced before atomic replacement. We never delete acknowledged
// IDs: these small tombstones stop an unexpected duplicate claim being printed twice.
async function durableWrite(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  if (process.platform !== 'win32') {
    const directory = await open(path.dirname(file), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
export class Journal {
  constructor(directory, { profile = '' } = {}) {
    this.directory = directory;
    this.profile = profile;
    this.pending = new Map();
  }
  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.release = await lockfile.lock(this.directory, {
      realpath: true,
      stale: 60000,
      update: 10000,
      retries: 0,
      onCompromised: () => {
        // Continuing after losing exclusivity could duplicate physical output.
        console.error(
          'Print-agent lock lost. Stopping; inspect pending jobs before restarting.'
        );
        process.exit(1);
      },
    });
    try {
      if (!assertProfileDirectory(this.directory, this.profile))
        await durableWrite(path.join(this.directory, 'profile.json'), {
          profile: this.profile,
        });
      const instancePath = path.join(this.directory, 'instance.json');
      try {
        this.instanceId = JSON.parse(
          await readFile(instancePath, 'utf8')
        ).instanceId;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        this.instanceId = randomUUID();
        await durableWrite(instancePath, { instanceId: this.instanceId });
      }
      if (!/^[0-9a-f-]{36}$/i.test(this.instanceId))
        throw new Error(
          'Print-agent instance journal is damaged; preserve it and contact the administrator.'
        );
      for (const name of await readdir(this.directory)) {
        if (!name.startsWith('job-') || !name.endsWith('.json')) continue;
        const entry = JSON.parse(
          await readFile(path.join(this.directory, name), 'utf8')
        );
        if (
          !entry.id ||
          !entry.leaseToken ||
          !['claimed', 'writing', 'finished'].includes(entry.phase)
        )
          throw new Error(
            'A print journal record is damaged. Do not delete the journal; inspect the print queue.'
          );
        if (!entry.acknowledged) this.pending.set(entry.id, entry);
      }
    } catch (error) {
      await this.release();
      throw error;
    }
    return this;
  }
  file(id) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(String(id)))
      throw new Error('Invalid journal job ID.');
    return path.join(this.directory, `job-${id}.json`);
  }
  async get(id) {
    try {
      return JSON.parse(await readFile(this.file(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  async put(entry) {
    const value = { ...entry, updatedAt: new Date().toISOString() };
    await durableWrite(this.file(entry.id), value);
    if (value.acknowledged) this.pending.delete(value.id);
    else this.pending.set(value.id, value);
    return value;
  }
  async acknowledge(entry) {
    return this.put({ ...entry, acknowledged: true });
  }
  async close() {
    if (this.release) {
      await this.release();
      this.release = null;
    }
  }
}
