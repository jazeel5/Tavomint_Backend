import test from 'node:test';
import assert from 'node:assert/strict';
import { PrintWorker, SafetyStop } from '../src/worker.js';
const now = () => Date.now();
const makeJob = () => ({
  id: 'job-1',
  kind: 'kot',
  leaseToken: 'x'.repeat(40),
  html: 'safe',
  paperWidth: 80,
  leaseExpiresAt: new Date(now() + 120000).toISOString(),
});
class MemoryJournal {
  constructor() {
    this.pending = new Map();
    this.saved = new Map();
    this.instanceId = 'instance';
    this.history = [];
  }
  async get(id) {
    return this.saved.get(id);
  }
  async put(entry) {
    const copy = { ...entry };
    this.saved.set(copy.id, copy);
    this.history.push(copy.phase);
    if (copy.acknowledged) this.pending.delete(copy.id);
    else this.pending.set(copy.id, copy);
    return copy;
  }
  async acknowledge(entry) {
    return this.put({ ...entry, acknowledged: true });
  }
}
function fixture() {
  const journal = new MemoryJournal();
  const calls = [];
  const job = makeJob();
  let output = 0;
  let claimCount = 0;
  const cloud = {
    claim: async () => ({ job: claimCount++ === 0 ? job : null }),
    start: async () => {
      calls.push('start');
      return {
        job: {
          id: job.id,
          status: 'printing',
          leaseExpiresAt: new Date(now() + 120000).toISOString(),
        },
      };
    },
    result: async (entry) => {
      calls.push(entry.status);
    },
  };
  const worker = new PrintWorker({
    journal,
    cloud,
    renderer: { render: async () => Buffer.alloc(1) },
    send: async () => {
      assert.equal(journal.saved.get(job.id).phase, 'writing');
      assert.ok(calls.includes('start'));
      output++;
    },
    printers: {
      kot: { host: '192.168.1.1' },
      receipt: { host: '192.168.1.2' },
    },
    raster: () => [Buffer.from('test')],
    log: () => {},
  });
  return { journal, cloud, worker, job, calls, output: () => output };
}
test('journals before printer output and acknowledges sent once', async () => {
  const f = fixture();
  await f.worker.tick();
  assert.equal(f.output(), 1);
  assert.deepEqual(f.calls, ['start', 'sent']);
  assert.deepEqual(f.journal.history, [
    'claimed',
    'writing',
    'finished',
    'finished',
  ]);
  assert.equal(f.journal.pending.size, 0);
});
test('every kitchen is routed to its exact locally configured destination', async () => {
  const printers = {
    kot: { host: '192.168.1.15', port: 9100 },
    receipt: { host: '192.168.1.135', port: 9100 },
    juice: { host: '192.168.1.20', port: 9100 },
    food: { host: '192.168.1.21', port: 9100 },
    fast_food: { host: '192.168.1.22', port: 9100 },
  };
  for (const printerKey of Object.keys(printers)) {
    const f = fixture();
    f.worker.printers = printers;
    f.job.printerKey = printerKey;
    f.job.kind = printerKey === 'receipt' ? 'receipt' : 'kot';
    // A cloud payload cannot redirect a job to a different network host.
    f.job.host = '192.168.1.99';
    f.job.printer = { host: '192.168.1.98', port: 9101 };
    let destination;
    f.worker.send = async (target) => {
      destination = target;
    };
    f.cloud.claim = async (instanceId, printerKeys) => {
      assert.equal(instanceId, 'instance');
      assert.deepEqual(printerKeys, Object.keys(printers));
      return { job: f.job };
    };
    await f.worker.tick();
    assert.deepEqual(destination, printers[printerKey]);
    assert.equal(f.journal.saved.get(f.job.id).printerKey, printerKey);
    assert.equal(f.journal.saved.get(f.job.id).status, 'sent');
  }
});
test('legacy jobs with no printer key keep their original KOT and bill routes', async () => {
  for (const kind of ['kot', 'receipt']) {
    const f = fixture();
    f.job.kind = kind;
    let destination;
    f.worker.send = async (target) => {
      destination = target;
    };
    await f.worker.tick();
    assert.deepEqual(destination, f.worker.printers[kind]);
  }
});
test('unknown or incompatible printer keys fail without rendering, authorisation or output', async () => {
  for (const [kind, printerKey] of [
    ['kot', 'unconfigured'],
    ['kot', 'constructor'],
    ['kot', 'receipt'],
    ['receipt', 'kot'],
    ['receipt', 'juice'],
  ]) {
    const f = fixture();
    f.job.kind = kind;
    f.job.printerKey = printerKey;
    f.worker.printers.juice = { host: '192.168.1.3', port: 9100 };
    let renders = 0;
    f.worker.renderer.render = async () => {
      renders++;
      return Buffer.alloc(1);
    };
    await f.worker.tick();
    assert.equal(f.output(), 0);
    assert.equal(renders, 0);
    assert.deepEqual(f.calls, ['failed']);
    const entry = f.journal.saved.get(f.job.id);
    assert.equal(entry.status, 'failed');
    assert.equal(entry.outputMayHaveOccurred, false);
    assert.match(entry.error, /printer key is missing or incompatible/);
    assert.equal(f.journal.pending.size, 0);
  }
});
test('cloud acknowledgement failure persists sent and retries result without resending', async () => {
  const f = fixture();
  let count = 0;
  f.cloud.result = async () => {
    if (count++ === 0) throw new Error('offline');
  };
  await assert.rejects(f.worker.tick(), /offline/);
  assert.equal(f.output(), 1);
  assert.equal(f.journal.pending.get(f.job.id).status, 'sent');
  await f.worker.tick();
  assert.equal(f.output(), 1);
  assert.equal(f.journal.pending.size, 0);
});
test('restart after write starts reports uncertain without printing again', async () => {
  const f = fixture();
  await f.journal.put({
    id: f.job.id,
    leaseToken: f.job.leaseToken,
    phase: 'writing',
    acknowledged: false,
  });
  await f.worker.recover();
  assert.deepEqual(f.calls, ['uncertain']);
  assert.equal(f.output(), 0);
});
test('restart before write reports failure, preserving safe-to-reprint distinction', async () => {
  const f = fixture();
  await f.journal.put({
    id: f.job.id,
    leaseToken: f.job.leaseToken,
    phase: 'claimed',
    acknowledged: false,
  });
  await f.worker.recover();
  assert.deepEqual(f.calls, ['failed']);
  assert.equal(f.output(), 0);
});
test('zero-byte failure differs from partial transmission', async () => {
  for (const bytesAttempted of [0, 1]) {
    const f = fixture();
    f.worker.send = async () => {
      throw Object.assign(new Error('printer error'), { bytesAttempted });
    };
    await f.worker.tick();
    assert.equal(
      f.journal.saved.get(f.job.id).status,
      bytesAttempted ? 'uncertain' : 'failed'
    );
  }
});
test('expired claim, short start lease, render error never print', async () => {
  for (const failure of ['expired', 'short', 'render']) {
    const f = fixture();
    if (failure === 'expired')
      f.job.leaseExpiresAt = new Date(now() - 1).toISOString();
    if (failure === 'short')
      f.cloud.start = async () => ({
        job: {
          id: f.job.id,
          status: 'printing',
          leaseExpiresAt: new Date(now() + 10000).toISOString(),
        },
      });
    if (failure === 'render')
      f.worker.renderer.render = async () => {
        throw new Error('render failed');
      };
    await f.worker.tick();
    assert.equal(f.output(), 0);
    assert.equal(f.journal.saved.get(f.job.id).status, 'failed');
  }
});
test('invalid or mismatched authorizations never begin physical output', async () => {
  for (const patch of [
    { leaseExpiresAt: 'invalid' },
    { leaseExpiresAt: undefined },
    { id: 'different-job' },
    { id: undefined },
  ]) {
    const f = fixture();
    f.cloud.start = async () => ({
      job: {
        id: f.job.id,
        status: 'printing',
        leaseExpiresAt: new Date(now() + 120000).toISOString(),
        ...patch,
      },
    });
    await f.worker.tick();
    assert.equal(f.output(), 0);
    assert.equal(f.journal.saved.get(f.job.id).status, 'failed');
    assert.ok(!f.journal.history.includes('writing'));
  }
});
test('lost start response safely reports failed because physical output never began', async () => {
  const f = fixture();
  f.cloud.start = async () => {
    throw new Error('lost response');
  };
  await f.worker.tick();
  assert.equal(f.output(), 0);
  assert.equal(f.journal.saved.get(f.job.id).status, 'failed');
});
test('duplicate claimed job is stopped rather than printed again', async () => {
  const f = fixture();
  await f.worker.tick();
  f.cloud.claim = async () => ({ job: f.job });
  await assert.rejects(f.worker.tick(), SafetyStop);
  assert.equal(f.output(), 1);
});
test('failure to durably record writing prevents network writes', async () => {
  const f = fixture();
  const put = f.journal.put.bind(f.journal);
  f.journal.put = async (entry) => {
    if (entry.phase === 'writing') throw new Error('disk full');
    return put(entry);
  };
  await assert.rejects(f.worker.tick(), /disk full/);
  assert.equal(f.output(), 0);
});
test('failure to record sent outcome recovers uncertain instead of sending again', async () => {
  const f = fixture();
  const put = f.journal.put.bind(f.journal);
  f.journal.put = async (entry) => {
    if (entry.status === 'sent') throw new Error('disk failed');
    return put(entry);
  };
  await assert.rejects(f.worker.tick(), /disk failed/);
  assert.equal(f.output(), 1);
  f.journal.put = put;
  await f.worker.recover();
  assert.equal(f.journal.saved.get(f.job.id).status, 'uncertain');
  assert.equal(f.output(), 1);
});
test('cancellation during rendering does not print or block unrelated future jobs', async () => {
  const f = fixture();
  f.cloud.start = async () => {
    throw Object.assign(new Error('cancelled'), { status: 409 });
  };
  f.cloud.result = async () => {
    throw Object.assign(new Error('cancelled'), { status: 409 });
  };
  await f.worker.tick();
  assert.equal(f.output(), 0);
  assert.equal(f.journal.pending.size, 0);
  assert.equal(f.journal.saved.get(f.job.id).cloudResultRejected, true);
  assert.equal(await f.worker.tick(), false);
});
test('replaced claim can be reclaimed only when no possible output and a new lease', async () => {
  const f = fixture();
  await f.journal.put({
    id: f.job.id,
    leaseToken: 'old-lease',
    phase: 'finished',
    acknowledged: true,
    status: 'failed',
    cloudResultRejected: true,
    outputMayHaveOccurred: false,
  });
  await f.worker.tick();
  assert.equal(f.output(), 1);
});
test('rejected late result retains uncertain evidence without blocking unrelated jobs or resending', async () => {
  const f = fixture();
  await f.journal.put({
    id: 'prior-job',
    leaseToken: 'old-lease',
    phase: 'writing',
    acknowledged: false,
  });
  const original = f.cloud.result;
  f.cloud.result = async (entry) => {
    if (entry.id === 'prior-job')
      throw Object.assign(new Error('replaced lease'), { status: 409 });
    return original(entry);
  };
  await f.worker.tick();
  assert.equal(f.output(), 1);
  assert.equal(f.journal.saved.get('prior-job').status, 'uncertain');
  assert.equal(f.journal.saved.get('prior-job').cloudResultRejected, true);
  f.cloud.claim = async () => ({ job: { ...f.job, id: 'prior-job' } });
  await assert.rejects(f.worker.tick(), SafetyStop);
  assert.equal(f.output(), 1);
});
