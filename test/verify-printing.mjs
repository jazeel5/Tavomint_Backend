import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called only by the existing disposable-database integration harness. No
// restaurant database, LAN printer or external service is contacted here.
export async function verifyPrinting({
  test,
  admin,
  kitchen,
  menu,
  baseUrl,
  appPool,
}) {
  const instanceA = randomUUID(),
    instanceB = randomUUID();
  let settings, agentA, agentB, order, kotJob, billJob;
  const newOrder = () =>
    admin.call(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: [{ menuItemId: menu.id, quantity: 1, notes: 'Print test' }],
        idempotencyKey: randomUUID(),
      },
      201
    );
  const machine = async (agent, path, body, expected = 200) => {
    const response = await fetch(`${baseUrl}/api/print-agent${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(agent ? { Authorization: `Bearer ${agent.token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(
      response.status,
      expected,
      `Print agent ${path}: expected ${expected}, received ${response.status}: ${result.error?.message || ''}`
    );
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(
      response.headers.getSetCookie().length,
      0,
      'Machine requests must not create browser sessions.'
    );
    return result;
  };
  const enqueue = (source, kind = 'kot', extra = {}) =>
    admin.call(
      'POST',
      '/printing/jobs',
      {
        kind,
        sourceId: kind === 'kot' ? source.kotTickets[0].id : source.id,
        requestKey: randomUUID(),
        ...extra,
      },
      201
    );
  const currentJob = async (id) =>
    (await admin.call('GET', '/printing/jobs?pageSize=100')).items.find(
      (job) => job.id === id
    );
  await test('Print settings validate uploads, restrict administration and preview readable documents', async () => {
    settings = await admin.call('GET', '/printing/settings');
    assert.equal(settings.kot.fontSize, 14);
    assert.equal(settings.receipt.fontSize, 14);
    await kitchen.call('GET', '/printing/settings');
    await kitchen.call('PUT', '/printing/settings', settings, 403);
    await admin.call(
      'PUT',
      '/printing/settings',
      { ...settings, autoPrintKot: true },
      409
    );
    for (const logoDataUrl of [
      'https://evil.example/logo.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png;base64,YWJj',
    ])
      await admin.call(
        'PUT',
        '/printing/settings',
        { ...settings, logoDataUrl },
        400
      );
    const preview = await admin.call('POST', '/printing/preview', {
      kind: 'kot',
      config: settings,
    });
    assert.match(preview.html, /SAMPLE/);
    assert.match(preview.html, /body\{[^}]*font-size:14px/);
    await kitchen.call('POST', '/printing/preview', { kind: 'kot' }, 403);
    await machine(null, '/claim', { instanceId: instanceA }, 401);
  });
  await test('Print sizes accept 12/14/16, preserve saved choices and safely read legacy 18 px settings', async () => {
    for (const fontSize of [12, 14, 16]) {
      const selected = {
        ...settings,
        kot: { ...settings.kot, fontSize },
        receipt: { ...settings.receipt, fontSize },
      };
      assert.deepEqual(
        await admin.call('PUT', '/printing/settings', selected),
        selected
      );
      assert.deepEqual(await admin.call('GET', '/printing/settings'), selected);
      for (const kind of ['kot', 'receipt']) {
        const preview = await admin.call('POST', '/printing/preview', { kind });
        assert.match(
          preview.html,
          new RegExp(`body\\{[^}]*font-size:${fontSize}px`)
        );
        const unsupported = {
          ...selected,
          [kind]: { ...selected[kind], fontSize: 18 },
        };
        await admin.call('PUT', '/printing/settings', unsupported, 400);
        await admin.call(
          'POST',
          '/printing/preview',
          { kind, config: unsupported },
          400
        );
      }
    }
    const legacy = {
      ...settings,
      kot: { ...settings.kot, fontSize: 18 },
      receipt: { ...settings.receipt, fontSize: 14 },
    };
    await appPool.query('UPDATE print_settings SET config=$1 WHERE id=true', [
      JSON.stringify(legacy),
    ]);
    const normalized = await admin.call('GET', '/printing/settings');
    assert.equal(normalized.kot.fontSize, 16);
    assert.equal(normalized.receipt.fontSize, 14);
    const preview = await admin.call('POST', '/printing/preview', {
      kind: 'kot',
    });
    assert.match(preview.html, /body\{[^}]*font-size:16px/);
    assert.deepEqual(
      (await appPool.query('SELECT config FROM print_settings WHERE id=true'))
        .rows[0].config,
      legacy
    );
    await admin.call('PUT', '/printing/settings', settings);
  });
  await test('KOT and receipt body and item bold settings save independently and drive server previews', async () => {
    for (const kotBold of [true, false]) {
      for (const receiptBold of [true, false]) {
        const selected = {
          ...settings,
          kot: { ...settings.kot, boldText: kotBold, itemBoldText: !kotBold },
          receipt: {
            ...settings.receipt,
            boldText: receiptBold,
            itemBoldText: !receiptBold,
          },
        };
        assert.deepEqual(
          await admin.call('PUT', '/printing/settings', selected),
          selected
        );
        assert.deepEqual(
          await admin.call('GET', '/printing/settings'),
          selected
        );
        for (const kind of ['kot', 'receipt']) {
          const { html } = await admin.call('POST', '/printing/preview', {
            kind,
          });
          assert.match(
            html,
            new RegExp(
              `strong\\{font-weight:${selected[kind].boldText ? 800 : 400}\\}`
            )
          );
          assert.match(
            html,
            new RegExp(
              `\\.item-name\\{[^}]*font-weight:${selected[kind].itemBoldText ? 800 : 400}`
            )
          );
          assert.match(
            html,
            new RegExp(
              `body\\{[^}]*font-weight:${selected[kind].boldText ? 600 : 400}`
            )
          );
        }
      }
    }
    const legacy = structuredClone(settings);
    delete legacy.kot.boldText;
    delete legacy.receipt.boldText;
    const beforeLegacyWrite = await admin.call('GET', '/printing/settings');
    const restored = await admin.call('PUT', '/printing/settings', legacy);
    assert.equal(restored.kot.boldText, beforeLegacyWrite.kot.boldText);
    assert.equal(restored.receipt.boldText, beforeLegacyWrite.receipt.boldText);
    await admin.call(
      'PUT',
      '/printing/settings',
      {
        ...settings,
        kot: { ...settings.kot, boldText: 'false' },
      },
      400
    );
    await admin.call('PUT', '/printing/settings', settings);
  });
  await test('Print visibility switches persist independently, preview without saving and survive legacy clients', async () => {
    const keys = [
      'showRestaurantName',
      'showDocumentNumber',
      'showServiceType',
      'showTable',
      'showOrderNumber',
      'showDate',
      'showTime',
      'showCustomerName',
      'showCustomerPhone',
      'showCustomerAddress',
      'showCustomerEmail',
      'showKitchen',
      'showChangeNotice',
      'showItemChangeLabels',
      'showCancellationReason',
      'showPreviousKot',
      'showBillReference',
    ];
    const selected = structuredClone(settings);
    for (const key of keys) {
      assert.equal(settings.kot[key], true);
      assert.equal(settings.receipt[key], true);
      selected.kot[key] = false;
    }
    selected.kot.showCustomer = true;
    selected.kot.showStaff = false;
    const preview = await admin.call('POST', '/printing/preview', {
      kind: 'kot',
      config: selected,
    });
    const content = preview.html.split('<main id="print-document"')[1];
    for (const text of [
      'KOT #123',
      'Order #45',
      'Main kitchen',
      'Table 4',
      'dine in',
      'Sample guest',
      '90000 00000',
      '12 Market Road',
    ])
      assert.ok(!content.includes(text), text);
    assert.match(content, /SAMPLE · NOT AN ORDER/);
    assert.match(content, /Chicken biryani/);
    assert.deepEqual(
      await admin.call('GET', '/printing/settings'),
      settings,
      'A custom preview must not change saved settings'
    );
    try {
      assert.deepEqual(
        await admin.call('PUT', '/printing/settings', selected),
        selected
      );
      assert.deepEqual(await admin.call('GET', '/printing/settings'), selected);
      const legacy = structuredClone(selected);
      for (const kind of ['kot', 'receipt'])
        for (const key of keys) delete legacy[kind][key];
      assert.deepEqual(
        await admin.call('PUT', '/printing/settings', legacy),
        selected,
        'Older clients must not reset hidden fields'
      );
      for (const bad of [null, 'false', 0])
        await admin.call(
          'PUT',
          '/printing/settings',
          { ...selected, kot: { ...selected.kot, showServiceType: bad } },
          400
        );
      const restored = {
        ...selected,
        kot: { ...selected.kot, showServiceType: true },
      };
      await admin.call('PUT', '/printing/settings', restored);
      assert.match(
        (await admin.call('POST', '/printing/preview', { kind: 'kot' })).html,
        /dine in/
      );
      assert.equal(
        (await admin.call('GET', '/printing/settings')).kot.showChangeNotice,
        false
      );
    } finally {
      await admin.call('PUT', '/printing/settings', settings);
    }
  });
  await test('Agent pairing reveals one random token, stores only its hash and uses bearer-only authentication', async () => {
    agentA = await admin.call(
      'POST',
      '/printing/agents',
      { name: 'Integration restaurant PC' },
      201
    );
    agentB = await admin.call(
      'POST',
      '/printing/agents',
      { name: 'Integration backup PC' },
      201
    );
    assert.match(agentA.token, /^tav_print_[A-Za-z0-9_-]{43}$/);
    const rows = (await admin.call('GET', '/printing/agents')).items;
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes(agentA.token));
    assert.ok(!Object.keys(rows[0]).some((key) => /token|hash/i.test(key)));
    const stored = (
      await appPool.query('SELECT token_hash FROM print_agents WHERE id=$1', [
        agentA.agent.id,
      ])
    ).rows[0].token_hash;
    assert.equal(stored.length, 64);
    assert.notEqual(stored, agentA.token);
    await kitchen.call('GET', '/printing/agents', undefined, 403);
    assert.deepEqual(await kitchen.call('GET', '/printing/status'), {
      activeAgents: 2,
      onlineAgents: 0,
    });
    await admin.call(
      'POST',
      '/print-agent/claim',
      { instanceId: instanceA },
      401
    );
    await machine(agentA, '/claim', { instanceId: instanceA });
    assert.equal((await admin.call('GET', '/printing/status')).onlineAgents, 1);
    await machine(agentA, '/claim', { instanceId: randomUUID() }, 409);
  });
  await test('Print requests are idempotent, require explicit duplicates and enforce bill roles', async () => {
    order = await newOrder();
    const input = {
      kind: 'kot',
      sourceId: order.kotTickets[0].id,
      requestKey: randomUUID(),
    };
    kotJob = (await admin.call('POST', '/printing/jobs', input, 201)).job;
    const replay = (await admin.call('POST', '/printing/jobs', input)).job;
    assert.equal(replay.id, kotJob.id);
    const duplicate = await admin.request('POST', '/printing/jobs', {
      ...input,
      requestKey: randomUUID(),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.error.code, 'PRINT_DUPLICATE');
    const changed = await admin.request('POST', '/printing/jobs', {
      ...input,
      reprintReason: 'Changed request',
    });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.error.code, 'PRINT_REQUEST_CONFLICT');
    billJob = (await enqueue(order, 'receipt')).job;
    await kitchen.call(
      'POST',
      '/printing/jobs',
      { kind: 'receipt', sourceId: order.id, requestKey: randomUUID() },
      403
    );
    await kitchen.call(
      'POST',
      '/printing/preview',
      { kind: 'receipt', sourceId: order.id },
      403
    );
    await kitchen.call('POST', '/printing/preview', {
      kind: 'kot',
      sourceId: order.kotTickets[0].id,
    });
    const restricted = await kitchen.call('GET', '/printing/jobs');
    assert.ok(restricted.items.every((row) => row.kind === 'kot'));
    await kitchen.call('GET', '/printing/jobs?kind=receipt', undefined, 403);
    assert.ok(
      !JSON.stringify(await admin.call('GET', '/printing/jobs')).includes(
        'leaseToken'
      )
    );
    await admin.call('GET', '/printing/jobs?pageSize=101', undefined, 400);
    for (const query of ['page=1&page=2', 'page=1e2', 'page=', 'page=0'])
      await admin.call('GET', '/printing/jobs?' + query, undefined, 400);
    await admin.call(
      'POST',
      '/printing/jobs',
      { kind: 'kot', sourceId: randomUUID(), requestKey: randomUUID() },
      404
    );
  });
  await test('Hiding print details changes future previews but preserves queued paper copies', async () => {
    const before = (
      await appPool.query(
        'SELECT id, html FROM print_jobs WHERE id = ANY($1::uuid[]) ORDER BY id',
        [[kotJob.id, billJob.id]]
      )
    ).rows;
    try {
      await admin.call('PUT', '/printing/settings', {
        ...settings,
        kot: {
          ...settings.kot,
          showServiceType: false,
          showOrderNumber: false,
          showDate: false,
          showTime: false,
        },
      });
      const preview = await admin.call('POST', '/printing/preview', {
        kind: 'kot',
        sourceId: order.kotTickets[0].id,
      });
      assert.doesNotMatch(preview.html, /class="details-row service-row"/);
      assert.doesNotMatch(preview.html, /class="details-row date-row"/);
      const after = (
        await appPool.query(
          'SELECT id, html FROM print_jobs WHERE id = ANY($1::uuid[]) ORDER BY id',
          [[kotJob.id, billJob.id]]
        )
      ).rows;
      assert.deepEqual(after, before);
    } finally {
      await admin.call('PUT', '/printing/settings', settings);
    }
  });
  await test('Concurrent workers claim distinct jobs and cannot start or acknowledge each other’s leases', async () => {
    const [a, b] = await Promise.all([
      machine(agentA, '/claim', { instanceId: instanceA }),
      machine(agentB, '/claim', { instanceId: instanceB }),
    ]);
    assert.ok(a.job && b.job);
    assert.notEqual(a.job.id, b.job.id);
    assert.deepEqual(
      new Set([a.job.id, b.job.id]),
      new Set([kotJob.id, billJob.id])
    );
    assert.match(a.job.html, /id="print-document"/);
    assert.equal(a.job.paperWidth, 80);
    assert.equal(
      (await machine(agentA, '/claim', { instanceId: instanceA })).job.id,
      a.job.id
    );
    await machine(
      agentB,
      `/jobs/${a.job.id}/start`,
      { leaseToken: a.job.leaseToken },
      409
    );
    await machine(
      agentA,
      `/jobs/${a.job.id}/start`,
      { leaseToken: randomUUID() },
      409
    );
    await machine(
      agentA,
      `/jobs/${a.job.id}/result`,
      { leaseToken: a.job.leaseToken, status: 'sent' },
      409
    );
    await machine(agentA, `/jobs/${a.job.id}/start`, {
      leaseToken: a.job.leaseToken,
    });
    await machine(agentA, `/jobs/${a.job.id}/start`, {
      leaseToken: a.job.leaseToken,
    });
    await admin.call('POST', `/printing/jobs/${a.job.id}/cancel`, {}, 409);
    await machine(agentA, `/jobs/${a.job.id}/result`, {
      leaseToken: a.job.leaseToken,
      status: 'sent',
    });
    await machine(agentA, `/jobs/${a.job.id}/result`, {
      leaseToken: a.job.leaseToken,
      status: 'sent',
    });
    await machine(
      agentA,
      `/jobs/${a.job.id}/result`,
      { leaseToken: a.job.leaseToken, status: 'failed' },
      409
    );
    await machine(agentB, `/jobs/${b.job.id}/result`, {
      leaseToken: b.job.leaseToken,
      status: 'failed',
      error: 'Render failed before any printer connection.',
    });
    assert.equal((await currentJob(a.job.id)).status, 'sent');
    assert.equal((await currentJob(b.job.id)).status, 'failed');
  });
  await test('Claims can be recovered before printing but stop automatically after three failed starts', async () => {
    const source = await newOrder(),
      queued = (await enqueue(source)).job;
    let claim = (await machine(agentA, '/claim', { instanceId: instanceA }))
      .job;
    const firstToken = claim.leaseToken;
    assert.equal(claim.id, queued.id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await appPool.query(
        "UPDATE print_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
        [queued.id]
      );
      claim = (await machine(agentA, '/claim', { instanceId: instanceA })).job;
      if (attempt < 3) assert.ok(claim && claim.leaseToken !== firstToken);
      else assert.equal(claim, null);
    }
    assert.equal((await currentJob(queued.id)).status, 'failed');
    assert.equal((await currentJob(queued.id)).attempts, 3);
    await machine(
      agentA,
      `/jobs/${queued.id}/start`,
      { leaseToken: firstToken },
      409
    );
  });
  await test('Simultaneous staff print requests create one job and a retry never overwrites a bill snapshot', async () => {
    const source = await newOrder();
    const inputs = [0, 1].map(() => ({
      kind: 'receipt',
      sourceId: source.id,
      requestKey: randomUUID(),
    }));
    const responses = await Promise.all(
      inputs.map((body) => admin.request('POST', '/printing/jobs', body))
    );
    assert.deepEqual(responses.map((row) => row.status).sort(), [201, 409]);
    const job = responses.find((row) => row.status === 201).data.job;
    const before = (
      await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [job.id])
    ).rows[0].html;
    await admin.call('POST', `/orders/${source.id}/pay`, {
      payments: [{ method: 'card', amountCents: source.totalCents }],
    });
    const after = (
      await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [job.id])
    ).rows[0].html;
    assert.equal(
      after,
      before,
      'Payment cannot silently alter an approved queued document.'
    );
    assert.match(after, /UNPAID/);
    const refreshed = (
      await admin.call('POST', '/printing/preview', {
        kind: 'receipt',
        sourceId: source.id,
      })
    ).html;
    assert.ok(!refreshed.includes('UNPAID'));
    await admin.call('POST', `/printing/jobs/${job.id}/cancel`, {});
  });
  await test('Started jobs become uncertain after disconnect and accept a late result without resending', async () => {
    const source = await newOrder(),
      queued = (await enqueue(source)).job;
    const claim = (await machine(agentA, '/claim', { instanceId: instanceA }))
      .job;
    await machine(agentA, `/jobs/${claim.id}/start`, {
      leaseToken: claim.leaseToken,
    });
    await appPool.query(
      "UPDATE print_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
      [claim.id]
    );
    assert.equal(
      (await machine(agentB, '/claim', { instanceId: instanceB })).job,
      null
    );
    assert.equal((await currentJob(queued.id)).status, 'uncertain');
    await machine(agentA, `/jobs/${claim.id}/result`, {
      leaseToken: claim.leaseToken,
      status: 'sent',
    });
    assert.equal((await currentJob(queued.id)).status, 'sent');
    const retryInput = {
      reason: 'Customer requested another copy',
      requestKey: randomUUID(),
    };
    const retry = (
      await admin.call(
        'POST',
        `/printing/jobs/${queued.id}/retry`,
        retryInput,
        201
      )
    ).job;
    assert.notEqual(retry.id, queued.id);
    assert.equal(retry.retryOf, queued.id);
    assert.equal(
      (
        await admin.call(
          'POST',
          `/printing/jobs/${queued.id}/retry`,
          retryInput
        )
      ).job.id,
      retry.id
    );
    const docs = (
      await appPool.query(
        'SELECT id,html FROM print_jobs WHERE id=ANY($1::uuid[])',
        [[queued.id, retry.id]]
      )
    ).rows;
    const originalHtml = docs.find((row) => row.id === queued.id).html;
    const copyHtml = docs.find((row) => row.id === retry.id).html;
    assert.equal(
      copyHtml,
      originalHtml.replace('<header>', '<header><p class="flag">REPRINT</p>'),
      'A retry retains the approved original snapshot while clearly identifying a second paper copy.'
    );
    await admin.call('POST', `/printing/jobs/${retry.id}/cancel`, {});
  });
  await test('Automatic KOT creation shares the order transaction and order replay cannot enqueue twice', async () => {
    settings = await admin.call('PUT', '/printing/settings', {
      ...settings,
      autoPrintKot: true,
    });
    const body = {
      type: 'takeaway',
      items: [{ menuItemId: menu.id, quantity: 1 }],
      idempotencyKey: randomUUID(),
    };
    const source = await admin.call('POST', '/orders', body, 201);
    await admin.call('POST', '/orders', body);
    const jobs = (
      await appPool.query(
        "SELECT * FROM print_jobs WHERE kind='kot' AND source_id=$1",
        [source.kotTickets[0].id]
      )
    ).rows;
    assert.equal(jobs.length, 1);
    await admin.call('POST', `/printing/jobs/${jobs[0].id}/cancel`, {});
    const { createOrder } =
      await import('../src/modules/orders/order.service.js');
    const { schemas } = await import('../src/shared/validation.js');
    const user = (await admin.call('GET', '/auth/me')).user;
    const db = await appPool.connect();
    let rolledBack;
    try {
      await db.query('BEGIN');
      rolledBack = (
        await createOrder(
          db,
          schemas.order.parse({ ...body, idempotencyKey: randomUUID() }),
          user
        )
      ).order;
      assert.equal(
        Number(
          (
            await db.query(
              'SELECT count(*) FROM print_jobs WHERE source_id=$1',
              [rolledBack.kotTickets[0].id]
            )
          ).rows[0].count
        ),
        1
      );
      await db.query('ROLLBACK');
    } finally {
      db.release();
    }
    assert.equal(
      Number(
        (
          await appPool.query(
            'SELECT count(*) FROM print_jobs WHERE source_id=$1',
            [rolledBack.kotTickets[0].id]
          )
        ).rows[0].count
      ),
      0
    );
    assert.equal(
      Number(
        (
          await appPool.query('SELECT count(*) FROM orders WHERE id=$1', [
            rolledBack.id,
          ])
        ).rows[0].count
      ),
      0
    );
    settings = await admin.call('PUT', '/printing/settings', {
      ...settings,
      autoPrintKot: false,
    });
  });
  await test('Cancelled meals, staff cancellation and stale requests cannot print when a PC reconnects', async () => {
    const source = await newOrder(),
      queued = (await enqueue(source)).job;
    await admin.call('POST', `/orders/${source.id}/cancel`, {
      reason: 'Cancelled before kitchen print',
    });
    assert.equal(
      (await machine(agentA, '/claim', { instanceId: instanceA })).job,
      null
    );
    assert.equal((await currentJob(queued.id)).status, 'cancelled');
    const staleSource = await newOrder(),
      stale = (await enqueue(staleSource)).job;
    await appPool.query(
      "UPDATE print_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",
      [stale.id]
    );
    assert.equal(
      (await machine(agentA, '/claim', { instanceId: instanceA })).job,
      null
    );
    assert.equal((await currentJob(stale.id)).status, 'cancelled');
    const third = await newOrder(),
      thirdJob = (await enqueue(third)).job;
    const claim = (await machine(agentA, '/claim', { instanceId: instanceA }))
      .job;
    await admin.call('POST', `/printing/jobs/${thirdJob.id}/cancel`, {});
    await machine(
      agentA,
      `/jobs/${thirdJob.id}/start`,
      { leaseToken: claim.leaseToken },
      409
    );
  });
  await test('A valid lease cannot extend the expiry of an unstarted print request', async () => {
    const source = await newOrder(),
      job = (await enqueue(source)).job;
    const claim = (await machine(agentA, '/claim', { instanceId: instanceA }))
      .job;
    assert.equal(claim.id, job.id);
    await appPool.query(
      "UPDATE print_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",
      [job.id]
    );
    await machine(
      agentA,
      `/jobs/${job.id}/start`,
      { leaseToken: claim.leaseToken },
      409
    );
    assert.equal(
      (await machine(agentA, '/claim', { instanceId: instanceA })).job,
      null
    );
    assert.equal((await currentJob(job.id)).status, 'cancelled');
  });
  await test('An offline queue full of expired requests recovers on enqueue', async () => {
    const source = await newOrder(),
      label = `expired queue ${randomUUID()}`;
    try {
      await appPool.query(
        `INSERT INTO print_jobs(kind,source_id,source_label,request_key,request_fingerprint,html,paper_width,printer_key,expires_at)
         SELECT 'receipt',$1::uuid,$2,gen_random_uuid(),'test','<main>test</main>',80,'receipt',now()-interval '1 second'
         FROM generate_series(1,500)`,
        [source.id, label]
      );
      const job = (await enqueue(source)).job;
      assert.equal(
        (
          await appPool.query(
            "SELECT count(*)::integer AS total FROM print_jobs WHERE source_label=$1 AND status='cancelled'",
            [label]
          )
        ).rows[0].total,
        500
      );
      await admin.call('POST', `/printing/jobs/${job.id}/cancel`, {});
    } finally {
      await appPool.query('DELETE FROM print_jobs WHERE source_label=$1', [
        label,
      ]);
    }
  });
  await test('Print snapshots cannot be mutated and old completed payloads are pruned without losing history', async () => {
    await assert.rejects(
      appPool.query("UPDATE print_jobs SET html='tampered' WHERE id=$1", [
        kotJob.id,
      ]),
      (error) => error.code === '23514'
    );
    await appPool.query(
      "UPDATE print_jobs SET finished_at=now()-interval '8 days' WHERE id=$1",
      [kotJob.id]
    );
    await machine(agentA, '/claim', { instanceId: instanceA });
    assert.equal(
      (
        await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [
          kotJob.id,
        ])
      ).rows[0].html,
      ''
    );
    assert.ok(await currentJob(kotJob.id));
  });
  await test('Revoking a print agent rejects its token and disabling the last agent stops automatic KOTs safely', async () => {
    settings = await admin.call('PUT', '/printing/settings', {
      ...settings,
      autoPrintKot: true,
    });
    const source = await newOrder();
    const claim = (await machine(agentA, '/claim', { instanceId: instanceA }))
      .job;
    assert.equal(claim.kind, 'kot');
    await machine(agentA, `/jobs/${claim.id}/start`, {
      leaseToken: claim.leaseToken,
    });
    await admin.call('DELETE', `/printing/agents/${agentA.agent.id}`);
    assert.equal((await currentJob(claim.id)).status, 'uncertain');
    await machine(agentA, '/claim', { instanceId: instanceA }, 401);
    const pending = await newOrder();
    await admin.call('DELETE', `/printing/agents/${agentB.agent.id}`);
    assert.equal(
      (await admin.call('GET', '/printing/settings')).autoPrintKot,
      false
    );
    assert.equal((await admin.call('GET', '/printing/status')).activeAgents, 0);
    const jobs = (await admin.call('GET', '/printing/jobs?pageSize=100')).items;
    assert.equal(
      jobs.find((job) => job.sourceId === pending.kotTickets[0].id).status,
      'cancelled'
    );
    await newOrder();
    await admin.call(
      'POST',
      '/printing/jobs',
      {
        kind: 'kot',
        sourceId: source.kotTickets[0].id,
        requestKey: randomUUID(),
        reprintReason: 'Cannot send without agent',
      },
      409
    );
    assert.ok(
      (await admin.call('GET', '/audit')).some(
        (row) => row.action === 'printing.agent_revoked'
      )
    );
  });
}
