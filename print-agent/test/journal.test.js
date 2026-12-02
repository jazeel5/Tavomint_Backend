import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Journal } from '../src/journal.js';
test('durable journal preserves identity, pending outcome and acknowledged tombstones across restart', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tavomint-agent-'));
  let journal;
  try {
    journal = await new Journal(directory).initialize();
    const id = journal.instanceId;
    await journal.put({
      id: '1',
      leaseToken: 'x'.repeat(40),
      phase: 'writing',
      acknowledged: false,
    });
    await assert.rejects(new Journal(directory).initialize(), {
      code: 'ELOCKED',
    });
    await journal.close();
    journal = await new Journal(directory).initialize();
    assert.equal(journal.instanceId, id);
    assert.equal(journal.pending.get('1').phase, 'writing');
    const result = await journal.put({
      ...journal.pending.get('1'),
      phase: 'finished',
      status: 'uncertain',
    });
    await journal.acknowledge(result);
    await journal.close();
    journal = await new Journal(directory).initialize();
    assert.equal(journal.pending.size, 0);
    assert.equal((await journal.get('1')).status, 'uncertain');
    await assert.rejects(journal.get('../escape'));
  } finally {
    await journal?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
