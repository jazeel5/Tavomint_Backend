import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// This runs exclusively against the disposable integration database. The test
// payee is never saved in restaurant settings or sent to a real printer.
export async function verifyPaymentQr({ test, admin, menu, appPool }) {
  await test('UPI settings survive legacy saves and print only unpaid receipt snapshots', async () => {
    const original = await admin.call('GET', '/printing/settings');
    const paymentQr = {
      enabled: true,
      upiId: 'qr-test@example',
      payeeName: 'Integration test payee',
    };
    let agent, job;
    try {
      for (const invalid of [
        { ...paymentQr, upiId: '' },
        { ...paymentQr, upiId: 'https://example.com' },
        { ...paymentQr, payeeName: '' },
      ])
        await admin.call(
          'PUT',
          '/printing/settings',
          { ...original, paymentQr: invalid },
          400
        );
      const selected = { ...original, autoPrintKot: false, paymentQr };
      const saved = await admin.call('PUT', '/printing/settings', selected);
      assert.deepEqual(saved.paymentQr, paymentQr);
      const { paymentQr: omitted, ...legacy } = selected;
      assert.deepEqual(
        (await admin.call('PUT', '/printing/settings', legacy)).paymentQr,
        paymentQr
      );
      const sample = await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
      });
      assert.match(sample.html, /SAMPLE/);
      assert.match(sample.html, /NOT FOR PAYMENT/);
      assert.match(sample.html, /class="payment-qr-image"/);

      agent = await admin.call(
        'POST',
        '/printing/agents',
        { name: 'UPI integration PC' },
        201
      );
      const order = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          items: [{ menuItemId: menu.id, quantity: 1 }],
          idempotencyKey: randomUUID(),
        },
        201
      );
      const preview = await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
        sourceId: order.id,
      });
      assert.match(preview.html, /class="payment-qr-image"/);
      assert.ok(preview.html.includes(paymentQr.upiId));
      const kot = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId: order.kotTickets[0].id,
      });
      assert.doesNotMatch(kot.html, /class="payment-qr-image"/);
      const queued = await admin.call(
        'POST',
        '/printing/jobs',
        { kind: 'receipt', sourceId: order.id, requestKey: randomUUID() },
        201
      );
      job = queued.job;
      const stored = async () =>
        (
          await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [
            job.id,
          ])
        ).rows[0].html;
      const snapshot = await stored();
      assert.ok(snapshot.includes(paymentQr.upiId));
      await admin.call('PUT', '/printing/settings', {
        ...selected,
        paymentQr: { ...paymentQr, enabled: false },
      });
      assert.equal(await stored(), snapshot);
      const disabled = await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
        sourceId: order.id,
      });
      assert.doesNotMatch(disabled.html, /class="payment-qr-image"/);

      await admin.call('PUT', '/printing/settings', selected);
      await admin.call('POST', `/orders/${order.id}/pay`, {
        payments: [{ method: 'upi', amountCents: order.totalCents }],
      });
      const paid = await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
        sourceId: order.id,
      });
      assert.doesNotMatch(paid.html, /class="payment-qr-image"/);
    } finally {
      if (job) await admin.call('POST', `/printing/jobs/${job.id}/cancel`, {});
      await admin.call('PUT', '/printing/settings', original);
      if (agent)
        await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
    }
  });
}
