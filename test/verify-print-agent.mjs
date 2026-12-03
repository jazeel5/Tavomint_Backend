import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CloudClient } from '../print-agent/src/cloud.js';
import { Journal } from '../print-agent/src/journal.js';
import { ReceiptRenderer } from '../print-agent/src/render.js';
import { PrintWorker } from '../print-agent/src/worker.js';
import { sendToPrinter } from '../print-agent/src/transport.js';

// Only called inside the parent harness's disposable database. These TCP
// listeners simulate kitchen and billing printers on loopback; restaurant LAN
// IPs are never used.
export async function verifyPrintAgent({ test, admin, menu, baseUrl }) {
  await test('Real print agent renders three isolated kitchen tickets and one bill to four TCP printers, recovering a lost acknowledgement without duplicate output', async () => {
    const originalConfig = await admin.call('GET', '/printing/settings');
    const directory = await mkdtemp(join(tmpdir(), 'tavomint-agent-e2e-'));
    const received = { kot: [], receipt: [], agent_juice: [], agent_fast: [] },
      servers = [];
    let journal, renderer, agent;
    try {
      const printers = {};
      for (const kind of Object.keys(received)) {
        const server = net.createServer((socket) => {
          const chunks = [];
          socket.on('data', (chunk) => chunks.push(chunk));
          socket.on('end', () => received[kind].push(Buffer.concat(chunks)));
        });
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        servers.push(server);
        printers[kind] = { host: '127.0.0.1', port: server.address().port };
      }
      const stations = [];
      for (const [name, printerKey] of [
        ['TCP juice kitchen', 'agent_juice'],
        ['TCP fast food kitchen', 'agent_fast'],
      ]) {
        const kitchen = await admin.call(
          'POST',
          '/kitchens',
          { name, printerKey },
          201
        );
        const item = await admin.call(
          'POST',
          '/menu-items',
          {
            categoryId: menu.categoryId,
            name: `${name} exclusive dish`,
            description: '',
            priceCents: 10000,
            isVeg: true,
            available: true,
            emoji: '🍽️',
            recipe: [],
            kitchenId: kitchen.id,
          },
          201
        );
        stations.push({ kitchen, item });
      }
      const expectedDishes = {
        kot: menu.name,
        ...Object.fromEntries(
          stations.map(({ kitchen, item }) => [kitchen.printerKey, item.name])
        ),
      };
      agent = await admin.call(
        'POST',
        '/printing/agents',
        { name: 'Isolated TCP test agent' },
        201
      );
      await admin.call('PUT', '/printing/settings', {
        ...originalConfig,
        autoPrintKot: true,
      });
      const order = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          items: [
            {
              menuItemId: menu.id,
              quantity: 1,
              notes: 'Network render verification',
            },
            ...stations.map(({ item }) => ({
              menuItemId: item.id,
              quantity: 1,
            })),
          ],
          idempotencyKey: randomUUID(),
        },
        201
      );
      assert.equal(order.kotTickets.length, 3);
      await admin.call(
        'POST',
        '/printing/jobs',
        { kind: 'receipt', sourceId: order.id, requestKey: randomUUID() },
        201
      );
      const cloud = new CloudClient({
        api: `${baseUrl}/api/print-agent`,
        token: agent.token,
      });
      const result = cloud.result.bind(cloud);
      let loseResponse = true;
      cloud.result = async (entry) => {
        const response = await result(entry);
        if (loseResponse) {
          loseResponse = false;
          throw new Error('Simulated lost acknowledgement');
        }
        return response;
      };
      journal = await new Journal(directory).initialize();
      renderer = new ReceiptRenderer({
        launchOptions:
          process.env.TEST_CHROME_CHANNEL === 'chrome'
            ? { channel: 'chrome' }
            : {},
      });
      const worker = new PrintWorker({
        cloud,
        journal,
        renderer: {
          render: async (job) => {
            for (const [key, name] of Object.entries(expectedDishes)) {
              assert.equal(
                job.html.includes(name),
                job.kind === 'receipt' || job.printerKey === key,
                `${job.printerKey} must contain only its assigned dishes; checking ${name}`
              );
            }
            return renderer.render(job);
          },
        },
        send: sendToPrinter,
        printers,
        log: () => {},
      });
      await assert.rejects(worker.tick(), /Simulated lost acknowledgement/);
      assert.equal(journal.pending.size, 1);
      assert.equal([...journal.pending.values()][0].status, 'sent');
      // Recovery first repeats only the acknowledgement, then sends the other
      // two kitchen tickets and the bill, without repeating any kitchen output.
      for (let remaining = 0; remaining < 3; remaining++)
        assert.equal(await worker.tick(), true);
      assert.equal(await worker.tick(), false);
      assert.equal(journal.pending.size, 0);
      for (const kind of Object.keys(received)) {
        assert.equal(
          received[kind].length,
          1,
          `${kind} must reach its own printer exactly once in this test`
        );
        assert.ok(received[kind][0].length > 1000);
        assert.deepEqual([...received[kind][0].subarray(0, 2)], [0x1b, 0x40]);
        assert.deepEqual(
          [...received[kind][0].subarray(-4)],
          [0x1d, 0x56, 66, 0]
        );
      }
      const jobs = (
        await admin.call('GET', '/printing/jobs?pageSize=100')
      ).items.filter(
        (job) =>
          job.sourceId === order.id ||
          order.kotTickets.some((ticket) => ticket.id === job.sourceId)
      );
      assert.equal(jobs.length, 4);
      assert.ok(jobs.every((job) => job.status === 'sent'));
    } finally {
      await renderer?.close();
      await journal?.close();
      for (const server of servers)
        await new Promise((resolve) => server.close(resolve));
      if (agent)
        await admin.call(
          'DELETE',
          `/printing/agents/${agent.agent.id}`,
          undefined
        );
      await admin.call('PUT', '/printing/settings', originalConfig);
      await rm(directory, { recursive: true, force: true });
    }
  });
}
