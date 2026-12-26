import { validateJob } from './config.js';
import { rasterize } from './raster.js';

export class SafetyStop extends Error {}
export class PrintWorker {
  constructor({
    cloud,
    journal,
    renderer,
    send,
    printers,
    raster = rasterize,
    log = console.log,
    now = Date.now,
  }) {
    Object.assign(this, {
      cloud,
      journal,
      renderer,
      send,
      printers,
      raster,
      log,
      now,
    });
  }
  async report(entry) {
    try {
      await this.cloud.result(entry);
    } catch (error) {
      if (error.status !== 409 && error.status !== 404) throw error;
      // A cancellation or replaced lease can make this outcome obsolete. Keep
      // the local evidence but do not block unrelated jobs or resend output.
      await this.journal.acknowledge({ ...entry, cloudResultRejected: true });
      this.log(
        `Job ${entry.id}: cloud status changed; local ${entry.status} outcome retained. Check the print queue before any reprint.`
      );
      return;
    }
    await this.journal.acknowledge(entry);
    this.log(
      `Job ${entry.id}: ${entry.status}${entry.status === 'sent' ? ' to printer (paper output not confirmed)' : ''}.`
    );
  }
  async recover() {
    for (const original of [...this.journal.pending.values()]) {
      let entry = original;
      if (entry.phase !== 'finished') {
        const status = entry.phase === 'writing' ? 'uncertain' : 'failed';
        entry = await this.journal.put({
          ...entry,
          phase: 'finished',
          status,
          outputMayHaveOccurred: status === 'uncertain',
          error:
            status === 'uncertain'
              ? 'The print service stopped during transmission. Check the printer before manually reprinting.'
              : 'The print service stopped before any printer data was written.',
        });
      }
      await this.report(entry);
    }
  }
  async tick() {
    // A pending acknowledgement always finishes before another claim. A cloud
    // failure cannot cause the previous physical output to be sent again.
    await this.recover();
    const response = await this.cloud.claim(
      this.journal.instanceId,
      Object.keys(this.printers)
    );
    if (!response.job) return false;
    const job = validateJob(response.job);
    const previous = await this.journal.get(job.id);
    const safeReclaim =
      previous?.cloudResultRejected &&
      previous.outputMayHaveOccurred === false &&
      previous.leaseToken !== job.leaseToken;
    if (previous && !safeReclaim)
      throw new SafetyStop(
        `Job ${job.id} was already processed locally. Printing paused to prevent duplicate output; inspect the cloud queue.`
      );
    let entry = await this.journal.put({
      id: job.id,
      printerKey: job.printerKey,
      leaseToken: job.leaseToken,
      phase: 'claimed',
      acknowledged: false,
      outputMayHaveOccurred: false,
    });
    let chunks;
    let printer;
    try {
      if (
        !Object.hasOwn(this.printers, job.printerKey) ||
        (job.kind === 'receipt' && job.printerKey !== 'receipt') ||
        (job.kind === 'kot' && job.printerKey === 'receipt')
      )
        throw Object.assign(new Error('Printer route is not configured.'), {
          code: 'PRINT_ROUTE_UNAVAILABLE',
        });
      printer = this.printers[job.printerKey];
      chunks = this.raster(await this.renderer.render(job), job.paperWidth);
      if (Date.parse(job.leaseExpiresAt) - this.now() < 20000)
        throw new Error('Print job lease expired before output started.');
      const start = await this.cloud.start(job);
      if (
        start?.job?.id !== job.id ||
        start.job.status !== 'printing' ||
        typeof start.job.leaseExpiresAt !== 'string' ||
        !(Date.parse(start.job.leaseExpiresAt) - this.now() >= 70000)
      )
        throw new Error('The cloud did not grant enough time to print safely.');
    } catch (error) {
      entry = await this.journal.put({
        ...entry,
        phase: 'finished',
        status: 'failed',
        error:
          error.code === 'PRINT_ROUTE_UNAVAILABLE'
            ? 'No printer data was sent. The requested printer key is missing or incompatible with this document. Check KITCHEN_PRINTERS and the kitchen assignment before reprinting.'
            : 'No printer data was sent. Rendering or print authorisation failed; check the print service setup and try again.',
      });
      await this.report(entry);
      return true;
    }
    // This fsync must finish before calling the transport. If it fails, stop.
    entry = await this.journal.put({
      ...entry,
      phase: 'writing',
      outputMayHaveOccurred: true,
    });
    let status = 'sent';
    let error;
    try {
      await this.send(printer, chunks);
    } catch (cause) {
      status = cause.bytesAttempted === 0 ? 'failed' : 'uncertain';
      error =
        status === 'failed'
          ? 'Could not connect to the printer; no bytes were sent. Check its LAN IP, power and network.'
          : 'Printer transmission was interrupted. Check the paper output before manually reprinting.';
    }
    // Failure to journal this outcome must not be retried; writing -> uncertain
    // on restart is deliberately conservative if the disk or process failed.
    entry = await this.journal.put({
      ...entry,
      phase: 'finished',
      status,
      outputMayHaveOccurred: status !== 'failed',
      ...(error ? { error } : {}),
    });
    await this.report(entry);
    return true;
  }
}
