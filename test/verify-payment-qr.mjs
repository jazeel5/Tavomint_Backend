import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  PAYMENT_QR_PREVIEW,
  qrPngDataUrl,
  receiptPaymentQr,
} from '../src/modules/printing/upi-qr.js';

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
      const selected = {
        ...original,
        autoPrintKot: false,
        paymentQr,
        kot: { ...original.kot, showPaymentQr: false },
        receipt: { ...original.receipt, showPaymentQr: true },
      };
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

  await test('KOT QR profiles preserve current bill references and final automatic-print balances through item and bill changes', async () => {
    const original = await admin.call('GET', '/printing/settings');
    const paymentQr = {
      enabled: true,
      upiId: 'kot-qr-test@example',
      payeeName: 'KOT integration test payee',
    };
    const selected = {
      ...original,
      autoPrintKot: true,
      paymentQr,
      kot: {
        ...original.kot,
        showPaymentQr: true,
        qrSizeMm: 25,
      },
      receipt: {
        ...original.receipt,
        showPaymentQr: false,
        qrSizeMm: 50,
      },
    };
    const sources = new Set();
    let agent;
    const remember = (order) => {
      for (const ticket of order.kotTickets) sources.add(ticket.id);
      return order;
    };
    const preview = async (kind, sourceId) =>
      (
        await admin.call('POST', '/printing/preview', {
          kind,
          ...(sourceId ? { sourceId } : {}),
        })
      ).html;
    const jobs = async (sourceId) =>
      (
        await appPool.query(
          "SELECT id,html,status FROM print_jobs WHERE kind='kot' AND source_id=$1 ORDER BY created_at,id",
          [sourceId]
        )
      ).rows;
    const assertBillQr = (html, order) => {
      const expected = receiptPaymentQr(order, paymentQr);
      assert.ok(expected, 'The current bill has a positive unpaid balance.');
      assert.equal(
        html.match(/class="payment-qr-image" src="([^"]+)"/)?.[1],
        expected.dataUrl,
        'The QR encodes the current bill ID, number and exact amount, not the KOT reference or line subtotal.'
      );
    };
    const assertAutoQr = async (order, previousIds = new Set()) => {
      const added = order.kotTickets.filter(
        (ticket) => !previousIds.has(ticket.id)
      );
      assert.equal(added.length, 1);
      const queued = await jobs(added[0].id);
      assert.equal(queued.length, 1);
      assert.equal(queued[0].status, 'queued');
      assertBillQr(queued[0].html, order);
      assertBillQr(await preview('kot', added[0].id), order);
      return queued[0];
    };
    const reprint = async (sourceId, reason) => {
      const { job } = await admin.call(
        'POST',
        '/printing/jobs',
        {
          kind: 'kot',
          sourceId,
          requestKey: randomUUID(),
          reprintReason: reason,
        },
        201
      );
      return (await jobs(sourceId)).find((row) => row.id === job.id).html;
    };
    try {
      agent = await admin.call(
        'POST',
        '/printing/agents',
        { name: 'KOT QR integration PC' },
        201
      );
      await admin.call('PUT', '/printing/settings', selected);
      for (const qrSizeMm of [24, 51, 30.5])
        await admin.call(
          'PUT',
          '/printing/settings',
          { ...selected, kot: { ...selected.kot, qrSizeMm } },
          400
        );
      const legacy = structuredClone(selected);
      delete legacy.paymentQr;
      for (const kind of ['kot', 'receipt']) {
        delete legacy[kind].showPaymentQr;
        delete legacy[kind].qrSizeMm;
      }
      const preserved = await admin.call('PUT', '/printing/settings', legacy);
      assert.deepEqual(preserved.paymentQr, paymentQr);
      for (const kind of ['kot', 'receipt']) {
        assert.equal(
          preserved[kind].showPaymentQr,
          selected[kind].showPaymentQr
        );
        assert.equal(preserved[kind].qrSizeMm, selected[kind].qrSizeMm);
      }
      const sample = await preview('kot');
      assert.match(sample, /SAMPLE — NOT FOR PAYMENT/);
      assert.ok(sample.includes(qrPngDataUrl(PAYMENT_QR_PREVIEW)));
      assert.match(sample, /payment-qr-image\{[^}]*width:25mm;height:25mm/);
      assert.doesNotMatch(await preview('receipt'), /class="payment-qr-image"/);

      const initial = remember(
        await admin.call(
          'POST',
          '/orders',
          {
            type: 'takeaway',
            items: [
              { menuItemId: menu.id, quantity: 1, notes: 'QR first guest' },
              { menuItemId: menu.id, quantity: 2, notes: 'QR second guest' },
            ],
            idempotencyKey: randomUUID(),
          },
          201
        )
      );
      const sourceId = initial.kotTickets[0].id;
      const initialJob = await assertAutoQr(initial);
      assert.doesNotMatch(
        await preview('receipt', initial.id),
        /class="payment-qr-image"/
      );
      await admin.call('PUT', '/printing/settings', {
        ...selected,
        kot: { ...selected.kot, showPaymentQr: false },
        receipt: { ...selected.receipt, showPaymentQr: true },
      });
      assert.doesNotMatch(
        await preview('kot', sourceId),
        /class="payment-qr-image"/
      );
      const receipt = await preview('receipt', initial.id);
      assertBillQr(receipt, initial);
      assert.match(receipt, /payment-qr-image\{[^}]*width:50mm;height:50mm/);
      assert.equal((await jobs(sourceId))[0].html, initialJob.html);
      await admin.call('PUT', '/printing/settings', selected);

      const appended = remember(
        await admin.call('POST', `/orders/${initial.id}/items`, {
          items: [
            { menuItemId: menu.id, quantity: 1, notes: 'QR appended item' },
          ],
          idempotencyKey: randomUUID(),
        })
      );
      assert.ok(appended.totalCents > initial.totalCents);
      await assertAutoQr(
        appended,
        new Set(initial.kotTickets.map((ticket) => ticket.id))
      );
      const amended = remember(
        await admin.call('POST', `/orders/${appended.id}/amend-items`, {
          idempotencyKey: randomUUID(),
          expectedUpdatedAt: appended.updatedAt,
          additions: [
            { menuItemId: menu.id, quantity: 1, notes: 'QR amendment item' },
          ],
          removals: [],
          reason: 'Add a dish before payment',
        })
      );
      assert.ok(amended.totalCents > appended.totalCents);
      await assertAutoQr(
        amended,
        new Set(appended.kotTickets.map((ticket) => ticket.id))
      );
      assert.equal((await jobs(sourceId))[0].html, initialJob.html);

      const split = await admin.call('POST', `/orders/${amended.id}/split`, {
        itemIds: [initial.items[0].id],
        reason: 'Guests need separate payment requests',
        idempotencyKey: randomUUID(),
      });
      assert.doesNotMatch(
        await preview('kot', sourceId),
        /class="payment-qr-image"/
      );
      assert.doesNotMatch(
        await reprint(sourceId, 'Review shared split kitchen ticket'),
        /class="payment-qr-image"/
      );
      const merged = await admin.call(
        'POST',
        `/orders/${split.split.id}/merge`,
        {
          sourceOrderIds: [split.source.id],
          reason: 'One guest will pay the combined bill',
          idempotencyKey: randomUUID(),
        }
      );
      assert.equal(merged.merged[0].status, 'merged');
      assert.notEqual(merged.target.id, initial.id);
      assertBillQr(await preview('kot', sourceId), merged.target);
      const mergedHtml = await reprint(
        sourceId,
        'Print the combined bill payment request'
      );
      assertBillQr(mergedHtml, merged.target);
      await admin.call('POST', `/orders/${merged.target.id}/pay`, {
        payments: [{ method: 'upi', amountCents: merged.target.totalCents }],
      });
      assert.doesNotMatch(
        await preview('kot', sourceId),
        /class="payment-qr-image"/
      );
      assert.equal((await jobs(sourceId))[0].html, initialJob.html);
      assert.ok((await jobs(sourceId)).some((job) => job.html === mergedHtml));
    } finally {
      if (sources.size) {
        const pending = (
          await appPool.query(
            "SELECT id FROM print_jobs WHERE kind='kot' AND source_id=ANY($1::uuid[]) AND status IN ('queued','claimed')",
            [[...sources]]
          )
        ).rows;
        for (const job of pending)
          await admin.call('POST', `/printing/jobs/${job.id}/cancel`, {});
      }
      await admin.call('PUT', '/printing/settings', original);
      if (agent)
        await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
    }
  });
}
