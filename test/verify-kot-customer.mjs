import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called only by the disposable-database integration harness. No restaurant
// database, LAN printer or external service is contacted here.
export async function verifyKotCustomer({ test, admin, menu, appPool }) {
  await test('KOT previews and queued prints include saved customer details and respect the visibility setting', async () => {
    const originalSettings = await admin.call('GET', '/printing/settings');
    const pair = await admin.call(
      'POST',
      '/printing/agents',
      { name: 'Customer KOT integration PC' },
      201
    );
    const guestDetails = {
      name: 'KOT delivery guest',
      phone: '9000000191',
      email: 'kot-delivery@example.test',
      address: 'Flat 4 & 5, First floor\nMarket Road, Mangalore',
    };
    const guest = await admin.call('POST', '/customers', guestDetails, 201);
    const visibleSettings = {
      ...originalSettings,
      autoPrintKot: true,
      kot: { ...originalSettings.kot, showCustomer: true },
    };
    const testJobIds = new Set();
    const delivery = () =>
      admin.call(
        'POST',
        '/orders',
        {
          type: 'delivery',
          customerId: guest.id,
          items: [{ menuItemId: menu.id, quantity: 2 }],
          idempotencyKey: randomUUID(),
        },
        201
      );
    const queuedHtml = async (ticketId) => {
      const jobs = (
        await appPool.query(
          "SELECT id,html,status FROM print_jobs WHERE kind='kot' AND source_id=$1",
          [ticketId]
        )
      ).rows;
      assert.equal(jobs.length, 1, 'Sending the order queues exactly one KOT.');
      assert.equal(jobs[0].status, 'queued');
      testJobIds.add(jobs[0].id);
      return jobs[0].html;
    };
    try {
      await admin.call('PUT', '/printing/settings', visibleSettings);
      const source = await delivery();
      const sourceId = source.kotTickets[0].id;
      const { html } = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId,
      });
      const queued = await queuedHtml(sourceId);
      for (const document of [html, queued]) {
        assert.ok(document.includes(guestDetails.name));
        assert.ok(document.includes(guestDetails.phone));
        assert.match(
          document,
          /Flat 4 &amp; 5, First floor\nMarket Road, Mangalore/
        );
        assert.ok(
          !document.includes(guestDetails.email),
          'KOT customer details omit email.'
        );
      }
      await admin.call('PUT', `/customers/${guest.id}`, {
        ...guestDetails,
        name: 'Changed profile name',
        phone: '9000000192',
        address: 'A different delivery address',
      });
      const saved = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId,
      });
      assert.equal(
        saved.html,
        html,
        'An existing order keeps its saved customer snapshot.'
      );
      assert.equal(
        await queuedHtml(sourceId),
        queued,
        'A queued KOT keeps its approved print snapshot.'
      );

      const hiddenSettings = {
        ...visibleSettings,
        kot: { ...visibleSettings.kot, showCustomer: false },
      };
      await admin.call('PUT', '/printing/settings', hiddenSettings);
      const hidden = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId,
      });
      for (const value of [
        guestDetails.name,
        guestDetails.phone,
        'Market Road, Mangalore',
      ])
        assert.ok(!hidden.html.includes(value));
      const privateOrder = await delivery();
      const privateHtml = await queuedHtml(privateOrder.kotTickets[0].id);
      for (const value of [
        'Changed profile name',
        '9000000192',
        'A different delivery address',
      ])
        assert.ok(
          !privateHtml.includes(value),
          'The queue respects disabled customer details.'
        );
    } finally {
      for (const jobId of testJobIds)
        await admin.call('POST', `/printing/jobs/${jobId}/cancel`, {});
      await admin.call('PUT', '/printing/settings', originalSettings);
      await admin.call('DELETE', `/printing/agents/${pair.agent.id}`);
    }
  });
}
