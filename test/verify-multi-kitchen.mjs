import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Runs only in the integration runner's disposable database. Machine clients
// acknowledge jobs without contacting any real printer or restaurant network.
export async function verifyMultiKitchen({
  test,
  admin,
  kitchen,
  menu,
  baseUrl,
  appPool,
}) {
  const originalConfig = await admin.call('GET', '/printing/settings');
  const agents = [];
  const itemInput = (item, kitchenId) => ({
    ...Object.fromEntries(
      [
        'categoryId',
        'name',
        'description',
        'priceCents',
        'isVeg',
        'available',
        'emoji',
        'recipe',
      ].map((key) => [key, item[key]])
    ),
    kitchenId,
  });
  const machine = async (path, body, agent, expected = 200) => {
    const response = await fetch(`${baseUrl}/api/print-agent${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agent.token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    assert.equal(
      response.status,
      expected,
      `${path}: ${result.error?.message || ''}`
    );
    return result;
  };
  const makeAgent = async (name, keys) => {
    const paired = await admin.call('POST', '/printing/agents', { name }, 201);
    const agent = { ...paired, instanceId: randomUUID(), keys };
    agents.push(agent);
    return agent;
  };
  const claim = async (agent) =>
    (
      await machine(
        '/claim',
        {
          instanceId: agent.instanceId,
          ...(agent.keys ? { printerKeys: agent.keys } : {}),
        },
        agent
      )
    ).job;
  const finish = async (agent, job) => {
    await machine(
      `/jobs/${job.id}/start`,
      { leaseToken: job.leaseToken },
      agent
    );
    await machine(
      `/jobs/${job.id}/result`,
      { leaseToken: job.leaseToken, status: 'sent' },
      agent
    );
  };
  const jobsFor = async (ticketIds) =>
    (
      await appPool.query(
        'SELECT * FROM print_jobs WHERE source_id=ANY($1::uuid[]) ORDER BY created_at,id',
        [ticketIds]
      )
    ).rows;
  let main,
    juice,
    fast,
    mainItem,
    juiceItem,
    fastItem,
    legacyAgent,
    juiceAgent,
    fastAgent,
    order;
  try {
    await test('Kitchen migration preserves the existing default assignment and kitchen configuration is role protected', async () => {
      const kitchens = await admin.call('GET', '/kitchens');
      main = kitchens.find((value) => value.isDefault);
      assert.ok(main?.active);
      assert.equal(main.printerKey, 'kot');
      assert.equal(
        (await admin.call('GET', '/menu-items')).find(
          (item) => item.id === menu.id
        ).kitchenId,
        main.id
      );
      assert.ok(
        (await admin.call('GET', '/bootstrap')).kitchens.some(
          (value) => value.id === main.id
        )
      );
      assert.ok((await kitchen.call('GET', '/kitchens')).length);
      await kitchen.call(
        'POST',
        '/kitchens',
        { name: 'Forbidden kitchen', printerKey: 'forbidden' },
        403
      );
      await admin.call(
        'PUT',
        `/kitchens/${main.id}`,
        { name: main.name, active: false },
        409
      );
    });

    await test('Kitchen names and printer keys validate and menu items require a real active kitchen', async () => {
      for (const input of [
        { name: '', printerKey: 'juice' },
        { name: 'Juice', printerKey: 'receipt' },
        { name: 'Juice', printerKey: 'http://printer' },
        { name: 'Juice', printerKey: '../juice' },
      ])
        await admin.call('POST', '/kitchens', input, 400);
      juice = await admin.call(
        'POST',
        '/kitchens',
        { name: 'Test juice kitchen', printerKey: 'test_juice' },
        201
      );
      fast = await admin.call(
        'POST',
        '/kitchens',
        { name: 'Test fast food kitchen', printerKey: 'test_fast' },
        201
      );
      await admin.call(
        'POST',
        '/kitchens',
        { name: 'Another juice kitchen', printerKey: juice.printerKey },
        409
      );
      await admin.call(
        'PUT',
        `/kitchens/${juice.id}`,
        { name: juice.name, active: true, printerKey: 'changed' },
        400
      );
      const base = {
        ...itemInput(menu, main.id),
        recipe: [],
        priceCents: 12000,
      };
      await admin.call(
        'POST',
        '/menu-items',
        { ...base, name: 'Invalid kitchen meal', kitchenId: randomUUID() },
        [400, 404]
      );
      mainItem = await admin.call(
        'POST',
        '/menu-items',
        { ...base, name: 'Routing biriyani' },
        201
      );
      juiceItem = await admin.call(
        'POST',
        '/menu-items',
        { ...base, kitchenId: juice.id, name: 'Routing orange juice' },
        201
      );
      fastItem = await admin.call(
        'POST',
        '/menu-items',
        { ...base, kitchenId: fast.id, name: 'Routing burger' },
        201
      );
      await admin.call(
        'PUT',
        `/kitchens/${juice.id}`,
        { name: juice.name, active: false },
        409
      );
      legacyAgent = await makeAgent('Legacy main and bill PC');
      juiceAgent = await makeAgent('Juice-only PC', [juice.printerKey]);
      fastAgent = await makeAgent('Fast-food-only PC', [fast.printerKey]);
      await admin.call('PUT', '/printing/settings', {
        ...originalConfig,
        autoPrintKot: true,
        kot: { ...originalConfig.kot, showRemovedLabel: true },
      });
    });

    await test('One mixed order creates three isolated KOTs with exactly one auto-print per kitchen and one combined bill', async () => {
      const input = {
        type: 'takeaway',
        idempotencyKey: randomUUID(),
        items: [mainItem, juiceItem, fastItem].map((item, index) => ({
          menuItemId: item.id,
          quantity: index + 1,
        })),
      };
      order = await admin.call('POST', '/orders', input, 201);
      assert.equal(order.kotTickets.length, 3);
      assert.equal(order.items.length, 3);
      const jobs = await jobsFor(order.kotTickets.map((ticket) => ticket.id));
      assert.equal(jobs.length, 3);
      for (const [station, item] of [
        [main, mainItem],
        [juice, juiceItem],
        [fast, fastItem],
      ]) {
        const ticket = order.kotTickets.find(
          (value) => value.kitchenId === station.id
        );
        assert.ok(ticket);
        assert.equal(ticket.kitchenName, station.name);
        assert.equal(ticket.printerKey, station.printerKey);
        assert.equal(ticket.items.length, 1);
        assert.equal(ticket.items[0].name, item.name);
        const job = jobs.find((value) => value.source_id === ticket.id);
        assert.equal(job.printer_key, station.printerKey);
        assert.ok(job.html.includes(station.name));
        assert.ok(job.html.includes(item.name));
        for (const other of [mainItem, juiceItem, fastItem].filter(
          (value) => value.id !== item.id
        ))
          assert.ok(!job.html.includes(other.name));
      }
      const repeated = await admin.call('POST', '/orders', input, [200, 201]);
      assert.equal(repeated.id, order.id);
      assert.equal(
        (await jobsFor(order.kotTickets.map((ticket) => ticket.id))).length,
        3
      );
      const receipt = await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
        sourceId: order.id,
      });
      for (const item of [mainItem, juiceItem, fastItem])
        assert.ok(receipt.html.includes(item.name));
      await admin.call(
        'POST',
        '/printing/jobs',
        { kind: 'receipt', sourceId: order.id, requestKey: randomUUID() },
        201
      );
    });

    await test('Old agents cannot claim other kitchens and each configured station receives only its own KOT', async () => {
      const mainJob = await claim(legacyAgent);
      assert.equal(mainJob.printerKey, 'kot');
      await finish(legacyAgent, mainJob);
      const receipt = await claim(legacyAgent);
      assert.equal(receipt.kind, 'receipt');
      assert.equal(receipt.printerKey, 'receipt');
      await finish(legacyAgent, receipt);
      assert.equal(
        await claim(legacyAgent),
        null,
        'Other kitchens must not fall back to the original printer.'
      );
      for (const [agent, station, item] of [
        [juiceAgent, juice, juiceItem],
        [fastAgent, fast, fastItem],
      ]) {
        const job = await claim(agent);
        assert.equal(job.printerKey, station.printerKey);
        assert.ok(job.html.includes(item.name));
        await finish(agent, job);
        assert.equal(await claim(agent), null);
      }
      const paired = (await admin.call('GET', '/printing/agents')).items;
      assert.deepEqual(
        paired.find((value) => value.id === juiceAgent.agent.id).printerKeys,
        [juice.printerKey]
      );
    });

    await test('Kitchen queue filters use matching counts and independent progress keeps the order active until every kitchen is ready', async () => {
      const page = await admin.call(
        'GET',
        `/kots?status=all&kitchenId=${juice.id}&page=1&pageSize=2`
      );
      assert.equal(page.total, 1);
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0].kitchenId, juice.id);
      await admin.call('GET', '/kots?kitchenId=bad-id', undefined, 400);
      for (const [index, ticket] of order.kotTickets.entries()) {
        await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
          status: 'preparing',
        });
        await kitchen.call('PATCH', `/kots/${ticket.id}/status`, {
          status: 'ready',
        });
        const current = await admin.call('GET', `/orders/${order.id}`);
        assert.equal(current.status, index === 2 ? 'ready' : 'open');
      }
    });

    await test('Reassignment and renaming do not reroute historical KOTs, their reprints or removal notices', async () => {
      const oldTicket = order.kotTickets.find(
        (ticket) => ticket.kitchenId === juice.id
      );
      const original = (await jobsFor([oldTicket.id]))[0];
      await admin.call(
        'PUT',
        `/menu-items/${juiceItem.id}`,
        itemInput(juiceItem, fast.id)
      );
      await admin.call('PUT', `/kitchens/${juice.id}`, {
        name: 'Renamed juice kitchen',
        active: true,
      });
      const freshOrder = await admin.call('GET', `/orders/${order.id}`);
      assert.equal(
        freshOrder.kotTickets.find((ticket) => ticket.id === oldTicket.id)
          .kitchenName,
        juice.name
      );
      const reprint = (
        await admin.call(
          'POST',
          `/printing/jobs/${original.id}/retry`,
          {
            requestKey: randomUUID(),
            reason: 'Verify original kitchen reprint',
          },
          201
        )
      ).job;
      assert.equal(reprint.printerKey, juice.printerKey);
      assert.equal(await claim(fastAgent), null);
      const claimed = await claim(juiceAgent);
      assert.equal(claimed.id, reprint.id);
      await finish(juiceAgent, claimed);
      await assert.rejects(
        appPool.query('UPDATE print_jobs SET printer_key=$2 WHERE id=$1', [
          original.id,
          fast.printerKey,
        ]),
        (error) => error.code === '23514'
      );
      const amended = await admin.call(
        'POST',
        `/orders/${order.id}/amend-items`,
        {
          idempotencyKey: randomUUID(),
          expectedUpdatedAt: freshOrder.updatedAt,
          additions: [
            {
              menuItemId: juiceItem.id,
              quantity: 1,
              notes: 'NEW KITCHEN ASSIGNMENT',
            },
          ],
          removals: [
            {
              itemId: freshOrder.items.find(
                (item) => item.menuItemId === juiceItem.id
              ).id,
              restoreStock: false,
            },
          ],
          reason: 'Replace juice after changing preparation kitchen',
        }
      );
      const newTicket = amended.kotTickets.find(
        (ticket) => !order.kotTickets.some((old) => old.id === ticket.id)
      );
      assert.equal(newTicket.kitchenId, fast.id);
      const replacement = await claim(fastAgent);
      assert.equal(replacement.printerKey, fast.printerKey);
      assert.ok(replacement.html.includes('NEW KITCHEN ASSIGNMENT'));
      assert.ok(!replacement.html.includes(mainItem.name));
      await finish(fastAgent, replacement);
      const removal = await claim(juiceAgent);
      assert.equal(removal.printerKey, juice.printerKey);
      assert.match(removal.html, /REMOVED — DO NOT PREPARE/);
      assert.match(removal.html, /class="kot-item cancelled"/);
      assert.ok(!removal.html.includes('NEW KITCHEN ASSIGNMENT'));
      await finish(juiceAgent, removal);
      assert.equal(await claim(legacyAgent), null);
      assert.equal(await claim(juiceAgent), null);
    });

    await test('Unconfigured kitchen jobs remain queued and cancelled orders never print when their kitchen reconnects', async () => {
      const pending = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          idempotencyKey: randomUUID(),
          items: [{ menuItemId: fastItem.id, quantity: 1 }],
        },
        201
      );
      assert.equal(await claim(legacyAgent), null);
      assert.equal(await claim(juiceAgent), null);
      const jobs = await jobsFor(pending.kotTickets.map((ticket) => ticket.id));
      assert.equal(jobs[0].status, 'queued');
      await admin.call('POST', `/orders/${pending.id}/cancel`, {
        reason: 'Cancel before kitchen printer reconnects',
      });
      assert.equal(await claim(fastAgent), null);
      assert.equal(
        (await jobsFor(pending.kotTickets.map((ticket) => ticket.id)))[0]
          .status,
        'cancelled'
      );
    });

    await test('Removing a local printer capability safely releases unstarted work without rerouting its destination', async () => {
      const pending = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          idempotencyKey: randomUUID(),
          items: [{ menuItemId: fastItem.id, quantity: 1 }],
        },
        201
      );
      const first = await claim(fastAgent);
      assert.equal(first.printerKey, fast.printerKey);
      const unsupported = await machine(
        '/claim',
        { instanceId: fastAgent.instanceId, printerKeys: ['kot'] },
        fastAgent
      );
      assert.equal(unsupported.job, null);
      await machine(
        `/jobs/${first.id}/start`,
        { leaseToken: first.leaseToken },
        fastAgent,
        409
      );
      assert.equal(
        (await jobsFor(pending.kotTickets.map((ticket) => ticket.id)))[0]
          .status,
        'queued'
      );
      assert.equal(await claim(legacyAgent), null);
      const resumed = await claim(fastAgent);
      assert.equal(resumed.id, first.id);
      assert.notEqual(resumed.leaseToken, first.leaseToken);
      assert.equal(resumed.printerKey, fast.printerKey);
      await finish(fastAgent, resumed);
    });

    await test('Migration supports old print-job inserts while rejecting mismatched or modified kitchen destinations', async () => {
      const ticket = order.kotTickets.find(
        (value) => value.kitchenId === juice.id
      );
      const source = (await jobsFor([ticket.id]))[0];
      const db = await appPool.connect();
      try {
        await db.query('BEGIN');
        const inherited = (
          await db.query(
            `INSERT INTO print_jobs(kind,source_id,source_label,request_key,request_fingerprint,html,paper_width)
           SELECT kind,source_id,source_label,$2,request_fingerprint,html,paper_width FROM print_jobs WHERE id=$1
           RETURNING printer_key,kitchen_name`,
            [source.id, randomUUID()]
          )
        ).rows[0];
        assert.equal(inherited.printer_key, juice.printerKey);
        assert.equal(inherited.kitchen_name, juice.name);
        await db.query('SAVEPOINT mismatched');
        await assert.rejects(
          db.query(
            `INSERT INTO print_jobs(kind,source_id,source_label,request_key,request_fingerprint,html,paper_width,printer_key,kitchen_name)
           SELECT kind,source_id,source_label,$2,request_fingerprint,html,paper_width,'kot',kitchen_name FROM print_jobs WHERE id=$1`,
            [source.id, randomUUID()]
          ),
          (error) => error.code === '23514'
        );
        await db.query('ROLLBACK TO SAVEPOINT mismatched');
        await assert.rejects(
          db.query('UPDATE kot_tickets SET printer_key=$2 WHERE id=$1', [
            ticket.id,
            'kot',
          ]),
          (error) => error.code === '23514'
        );
      } finally {
        await db.query('ROLLBACK');
        db.release();
      }
    });

    await test('Unused kitchens can be disabled without changing historical tickets and inactive kitchens reject new assignments', async () => {
      await admin.call('PUT', `/kitchens/${juice.id}`, {
        name: 'Renamed juice kitchen',
        active: false,
      });
      await admin.call(
        'PUT',
        `/menu-items/${mainItem.id}`,
        itemInput(mainItem, juice.id),
        [400, 409]
      );
      const historical = await admin.call(
        'GET',
        `/kots?status=all&kitchenId=${juice.id}`
      );
      assert.equal(historical.length, 2);
      assert.ok(historical.some((ticket) => ticket.changeNotice));
      assert.equal(historical[0].kitchenName, juice.name);
      await admin.call('PUT', `/kitchens/${juice.id}`, {
        name: 'Renamed juice kitchen',
        active: true,
      });
    });
  } finally {
    await admin.call('PUT', '/printing/settings', {
      ...originalConfig,
      autoPrintKot: false,
    });
    for (const agent of agents)
      await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
    if (!originalConfig.autoPrintKot)
      await admin.call('PUT', '/printing/settings', originalConfig);
  }
}
