import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { sendToPrinter } from '../src/transport.js';
class Socket extends EventEmitter {
  constructor(mode) {
    super();
    this.mode = mode;
    this.writes = [];
    this.destroyed = false;
    queueMicrotask(() =>
      mode === 'refuse'
        ? this.emit(
            'error',
            Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
          )
        : this.emit('connect')
    );
  }
  setTimeout() {}
  setNoDelay() {}
  write(chunk, callback) {
    this.writes.push(chunk);
    queueMicrotask(() =>
      this.mode === 'partial'
        ? this.emit('error', new Error('partial'))
        : callback()
    );
  }
  end(callback) {
    queueMicrotask(callback);
  }
  destroy() {
    this.destroyed = true;
  }
}
test('transmission preserves chunk order and closes without physical printer', async () => {
  const socket = new Socket('ok');
  const chunks = [Buffer.from('one'), Buffer.from('two')];
  const result = await sendToPrinter({}, chunks, {
    connect: () => socket,
    stripDelayMs: 0,
  });
  assert.equal(result.bytesAttempted, 6);
  assert.deepEqual(socket.writes, chunks);
  assert.equal(socket.destroyed, true);
});
test('transport distinguishes refused connection from possible partial output', async () => {
  for (const mode of ['refuse', 'partial']) {
    const socket = new Socket(mode);
    await assert.rejects(
      sendToPrinter({}, [Buffer.from('hello')], {
        connect: () => socket,
        stripDelayMs: 0,
      }),
      (error) => error.bytesAttempted === (mode === 'refuse' ? 0 : 5)
    );
  }
});
test('final socket flush failure reports possible output instead of success', async () => {
  const socket = new Socket('ok');
  socket.end = (done) => queueMicrotask(() => done(new Error('flush failed')));
  await assert.rejects(
    sendToPrinter({}, [Buffer.from('hello')], {
      connect: () => socket,
      stripDelayMs: 0,
    }),
    (error) => error.bytesAttempted === 5
  );
  assert.equal(socket.destroyed, true);
});
