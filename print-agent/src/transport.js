import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export class PrinterError extends Error {
  constructor(message, bytesAttempted = 0) {
    super(message);
    this.bytesAttempted = bytesAttempted;
  }
}
export async function sendToPrinter(
  target,
  chunks,
  { connect = net.createConnection, timeoutMs = 15000, stripDelayMs = 8 } = {}
) {
  let socket;
  let bytesAttempted = 0;
  let failure;
  const started = Date.now();
  try {
    socket = connect({ host: target.host, port: target.port });
    socket.setTimeout(timeoutMs);
    socket.on('timeout', () =>
      socket.destroy(new Error('Printer connection timed out.'))
    );
    socket.on('error', (error) => {
      failure = error;
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.once('close', () =>
        reject(new Error('Printer closed the connection.'))
      );
    });
    socket.setNoDelay(true);
    for (const chunk of chunks) {
      if (Date.now() - started > 60000)
        throw new Error('Printer exceeded the 60-second transmission limit.');
      if (failure || socket.destroyed)
        throw failure || new Error('Printer disconnected.');
      // Mark BEFORE write: an error can occur after partial bytes reached the device.
      bytesAttempted += chunk.length;
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          cleanup();
          reject(error);
        };
        const onClose = () =>
          onError(new Error('Printer disconnected during transmission.'));
        const cleanup = () => {
          socket.off('error', onError);
          socket.off('close', onClose);
        };
        socket.once('error', onError);
        socket.once('close', onClose);
        socket.write(chunk, (error) => {
          cleanup();
          if (error) reject(error);
          else resolve();
        });
      });
      if (stripDelayMs) await delay(stripDelayMs);
    }
    if (failure || socket.destroyed)
      throw failure || new Error('Printer disconnected before final flush.');
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () =>
        reject(new Error('Printer closed before final flush.'))
      );
      socket.end((error) => (error ? reject(error) : resolve()));
    });
    return { bytesAttempted };
  } catch (error) {
    const reason = [
      'ECONNREFUSED',
      'EHOSTUNREACH',
      'ETIMEDOUT',
      'ECONNRESET',
      'ENETUNREACH',
    ].includes(error.code)
      ? `Printer connection failed (${error.code}).`
      : 'Printer connection or transmission failed.';
    throw new PrinterError(reason, bytesAttempted);
  } finally {
    socket?.destroy();
  }
}
