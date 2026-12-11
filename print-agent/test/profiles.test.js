import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  stateDirectory,
  startupEntryName,
  agentProfile,
} from '../src/config.js';
import { Journal } from '../src/journal.js';
import { assertProfileDirectory } from '../src/profile-state.js';

test('profiles keep legacy defaults and require distinct absolute local state paths', () => {
  const local = path.join(tmpdir(), 'profile-tests-local');
  const defaults = { LOCALAPPDATA: local };
  assert.equal(agentProfile(defaults), '');
  assert.equal(startupEntryName(defaults), 'TavomintPrintAgent');
  assert.equal(
    stateDirectory(defaults),
    path.join(local, 'Tavomint', 'PrintAgent')
  );
  assert.equal(
    startupEntryName({ PRINT_AGENT_PROFILE: 'juice-2' }),
    'TavomintPrintAgent-juice-2'
  );
  for (const profile of [
    'Juice',
    'has spaces',
    '../escape',
    'a'.repeat(33),
    '2juice',
  ])
    assert.throws(
      () => agentProfile({ PRINT_AGENT_PROFILE: profile }),
      /PRINT_AGENT_PROFILE/
    );
  for (const directory of [
    '',
    'relative',
    '\\\\server\\share',
    '//server/share',
    path.join(local, 'Tavomint', 'PrintAgent'),
    '%LOCALAPPDATA%/juice',
  ])
    assert.throws(
      () =>
        stateDirectory({
          ...defaults,
          PRINT_AGENT_PROFILE: 'juice',
          PRINT_AGENT_STATE_DIR: directory,
        }),
      /separate from the default journal/
    );
  const custom = path.join(local, 'Juice');
  assert.equal(
    stateDirectory({
      ...defaults,
      PRINT_AGENT_PROFILE: 'juice',
      PRINT_AGENT_STATE_DIR: custom,
    }),
    custom
  );
});

test('journal ownership blocks another profile even after shutdown and through a directory alias', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'profile-journal-'));
  try {
    const journal = await new Journal(directory, {
      profile: 'food',
    }).initialize();
    const id = journal.instanceId;
    await journal.close();
    assert.equal(assertProfileDirectory(directory, 'food'), true);
    assert.throws(
      () =>
        assertProfileDirectory(
          path.join(directory, '..', path.basename(directory)),
          'juice'
        ),
      /different print-agent profile/
    );
    await assert.rejects(
      new Journal(directory, { profile: 'juice' }).initialize(),
      /different print-agent profile/
    );
    await assert.rejects(
      new Journal(directory).initialize(),
      /different print-agent profile/
    );
    const restarted = await new Journal(directory, {
      profile: 'food',
    }).initialize();
    assert.equal(restarted.instanceId, id);
    await restarted.close();
    assert.deepEqual(
      JSON.parse(await readFile(path.join(directory, 'profile.json'), 'utf8')),
      { profile: 'food' }
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('legacy journals upgrade in place but cannot become an additional company profile', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'legacy-journal-'));
  try {
    const oldId = '12345678-1234-1234-1234-123456789012';
    await writeFile(
      path.join(directory, 'instance.json'),
      JSON.stringify({ instanceId: oldId })
    );
    assert.throws(
      () => assertProfileDirectory(directory, 'juice'),
      /existing unprofiled/
    );
    const journal = await new Journal(directory).initialize();
    assert.equal(journal.instanceId, oldId);
    await journal.close();
    assert.equal(assertProfileDirectory(directory), true);
    await writeFile(path.join(directory, 'profile.json'), 'invalid');
    assert.throws(() => assertProfileDirectory(directory), /damaged/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
