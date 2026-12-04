import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Disposable-database integration checks only. The machine below simulates cloud
// acknowledgements; it never renders, opens a printer socket, or contacts a LAN.
export async function verifyKotPrinting({
  test,
  admin,
  menu,
  baseUrl,
  appPool,
}) {
  const originalSettings = await admin.call('GET', '/printing/settings');
  const instanceId = randomUUID();
  let agent;
  const machine = async (path, body, expected = 200) => {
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
    const accepted = Array.isArray(expected) ? expected : [expected];
    assert.ok(
      accepted.includes(response.status),
      `${path}: expected ${accepted.join('/')}, received ${response.status}: ${result.error?.message || ''}`
    );
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.getSetCookie().length, 0);
    return result;
  };
  const newOrder = (notes = ['REMOVE ORIGINAL LINE', 'KEEP ORIGINAL LINE']) =>
    admin.call(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        items: notes.map((note) => ({
          menuItemId: menu.id,
          quantity: 1,
          notes: note,
        })),
        idempotencyKey: randomUUID(),
      },
      201
    );
  const sourceJobs = async (sourceId) =>
    (
      await appPool.query(
        'SELECT id,kind,status,purpose,source_revision,html FROM print_jobs WHERE source_id=$1 ORDER BY created_at,id',
        [sourceId]
      )
    ).rows;
  const jobById = async (id) =>
    (await appPool.query('SELECT * FROM print_jobs WHERE id=$1', [id])).rows[0];
  const claim = async (expectedId) => {
    const result = (await machine('/claim', { instanceId })).job;
    assert.ok(result, 'Expected a queued print job.');
    if (expectedId) assert.equal(result.id, expectedId);
    return result;
  };
  const start = (job) =>
    machine(`/jobs/${job.id}/start`, { leaseToken: job.leaseToken });
  const finish = (job, status = 'sent') =>
    machine(`/jobs/${job.id}/result`, {
      leaseToken: job.leaseToken,
      status,
      ...(status === 'uncertain'
        ? {
            error:
              'Simulated unknown printer outcome; no actual printer was contacted.',
          }
        : {}),
    });
  const consume = async (id) => {
    const job = await claim(id);
    await start(job);
    await finish(job);
    return job;
  };
  const inputFor = (order, itemIds, reason = 'Guest cancelled this dish') => ({
    idempotencyKey: randomUUID(),
    expectedUpdatedAt: order.updatedAt,
    additions: [],
    removals: itemIds.map((itemId) => ({ itemId, restoreStock: false })),
    reason,
  });
  const amend = (order, input) =>
    admin.call('POST', `/orders/${order.id}/amend-items`, input);
  const enqueueReceipt = async (order) =>
    (
      await admin.call(
        'POST',
        '/printing/jobs',
        {
          kind: 'receipt',
          sourceId: order.id,
          requestKey: randomUUID(),
        },
        201
      )
    ).job;
  const rowCount = (html) =>
    (html.match(/class="kot-item(?: cancelled)?"/g) || []).length;
  const assertRemoval = (job, count = 1) => {
    assert.equal(job.purpose, 'removal');
    assert.match(job.html, /REMOVAL NOTICE — DO NOT PREPARE/);
    assert.match(job.html, /class="kot-item cancelled"/);
    assert.equal(
      rowCount(job.html),
      count,
      'A removal notice must contain only the newly removed lines.'
    );
  };
  try {
    await test('KOT amendment print checks use an authenticated simulated agent and automatic KOT queue', async () => {
      assert.equal(
        (await admin.call('GET', '/printing/status')).activeAgents,
        0
      );
      agent = await admin.call(
        'POST',
        '/printing/agents',
        { name: 'KOT amendment simulated PC' },
        201
      );
      await admin.call('PUT', '/printing/settings', {
        ...originalSettings,
        autoPrintKot: true,
        // Explicit removal labels remain independent of ordinary preparation notes.
        kot: {
          ...originalSettings.kot,
          showNotes: false,
          showRemovedLabel: true,
        },
      });
      assert.equal((await machine('/claim', { instanceId })).job, null);
    });

    await test('Editing a claimed KOT invalidates its frozen snapshot and queued receipt, then queues one updated KOT', async () => {
      const order = await newOrder();
      const ticketId = order.kotTickets[0].id;
      const originalKot = (await sourceJobs(ticketId))[0];
      const originalReceipt = await enqueueReceipt(order);
      const oldClaim = await claim(originalKot.id);
      const removed = order.items.find(
        (item) => item.notes === 'REMOVE ORIGINAL LINE'
      );
      assert.ok(removed);
      const input = inputFor(
        order,
        [removed.id],
        'Guest removed one dish before kitchen printing'
      );
      const updated = await amend(order, input);
      assert.equal(updated.items.length, 1);
      assert.equal(updated.removedItems.length, 1);
      assert.equal((await jobById(originalKot.id)).status, 'cancelled');
      assert.equal((await jobById(originalReceipt.id)).status, 'cancelled');
      assert.equal(
        (await jobById(originalKot.id)).html,
        originalKot.html,
        'Old approved HTML remains immutable.'
      );
      await machine(
        `/jobs/${oldClaim.id}/start`,
        { leaseToken: oldClaim.leaseToken },
        409
      );
      for (const job of [originalKot, originalReceipt]) {
        await admin.call(
          'POST',
          `/printing/jobs/${job.id}/retry`,
          {
            reason: 'Explicit retry must not resurrect superseded content',
            requestKey: randomUUID(),
          },
          409
        );
      }
      const replacement = (await sourceJobs(ticketId)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(replacement.length, 1);
      assert.equal(replacement[0].purpose, 'normal');
      assert.equal(
        replacement[0].source_revision,
        originalKot.source_revision + 1
      );
      assert.match(replacement[0].html, /UPDATED KOT/);
      assert.match(replacement[0].html, /class="kot-item cancelled"/);
      assert.match(replacement[0].html, /text-decoration:line-through/);
      assert.match(
        replacement[0].html,
        /Guest removed one dish before kitchen printing/
      );
      assert.doesNotMatch(replacement[0].html, /REMOVAL NOTICE/);
      assert.equal(
        rowCount(replacement[0].html),
        2,
        'An unprinted replacement includes active and visibly removed lines.'
      );
      await amend(order, input); // replay uses the original optimistic token
      assert.equal(
        (await sourceJobs(ticketId)).length,
        2,
        'Replayed amendment must not duplicate a replacement print.'
      );
      await consume(replacement[0].id);
      assert.equal((await machine('/claim', { instanceId })).job, null);
    });

    await test('A shared KOT can be amended after a split peer is cancelled, while later cancellations invalidate older copies', async () => {
      const original = await newOrder([
        'CANCEL FIRST PEER',
        'REMOVE ACTIVE LINE',
        'KEEP ACTIVE LINE',
        'CANCEL LATER PEER',
      ]);
      const ticketId = original.kotTickets[0].id;
      const oldJob = (await sourceJobs(ticketId))[0];
      const oldClaim = await claim(oldJob.id);
      const firstSplit = await admin.call(
        'POST',
        `/orders/${original.id}/split`,
        {
          itemIds: [
            original.items.find((item) => item.notes === 'CANCEL FIRST PEER')
              .id,
          ],
          idempotencyKey: randomUUID(),
          reason: 'Separate the first guest bill',
        }
      );
      const secondSplit = await admin.call(
        'POST',
        `/orders/${original.id}/split`,
        {
          itemIds: [
            firstSplit.source.items.find(
              (item) => item.notes === 'CANCEL LATER PEER'
            ).id,
          ],
          idempotencyKey: randomUUID(),
          reason: 'Separate another guest bill',
        }
      );
      await admin.call('POST', `/orders/${firstSplit.split.id}/cancel`, {
        reason: 'First guest cancelled their meal',
      });
      // Do not poll between cancellation and amendment: the original claimed
      // snapshot must still be pending when the replacement decision is made.
      const source = secondSplit.source;
      const removed = source.items.find(
        (item) => item.notes === 'REMOVE ACTIVE LINE'
      );
      const updated = await amend(
        source,
        inputFor(source, [removed.id], 'Remaining guest removed one dish')
      );
      assert.equal(updated.items.length, 1);
      assert.equal((await jobById(oldJob.id)).status, 'cancelled');
      await machine(
        `/jobs/${oldClaim.id}/start`,
        { leaseToken: oldClaim.leaseToken },
        409
      );
      const replacements = (await sourceJobs(ticketId)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(replacements.length, 1);
      const replacement = await jobById(replacements[0].id);
      assert.equal(replacement.purpose, 'normal');
      assert.deepEqual(replacement.cancelled_bill_ids, [firstSplit.split.id]);
      assert.equal(rowCount(replacement.html), 4);
      assert.equal(
        (replacement.html.match(/class="kot-item cancelled"/g) || []).length,
        2
      );
      assert.match(replacement.html, /CANCELLED/);
      assert.match(replacement.html, /REMOVED — DO NOT PREPARE/);
      assert.match(replacement.html, /Remaining guest removed one dish/);
      await assert.rejects(
        appPool.query(
          'UPDATE print_jobs SET cancelled_bill_ids=$2::uuid[] WHERE id=$1',
          [replacement.id, []]
        ),
        (error) => error.code === '23514'
      );
      await consume(replacement.id); // recovery must allow the captured cancelled peer

      const retry = (
        await admin.call(
          'POST',
          `/printing/jobs/${replacement.id}/retry`,
          {
            reason: 'Explicit copy of the updated shared KOT',
            requestKey: randomUUID(),
          },
          201
        )
      ).job;
      const retryClaim = await claim(retry.id);
      await admin.call('POST', `/orders/${secondSplit.split.id}/cancel`, {
        reason: 'Second guest cancelled after the copy was queued',
      });
      await machine(
        `/jobs/${retryClaim.id}/start`,
        { leaseToken: retryClaim.leaseToken },
        409
      );
      await admin.call(
        'POST',
        `/printing/jobs/${replacement.id}/retry`,
        {
          reason: 'An older copy must not resurrect the newly cancelled meal',
          requestKey: randomUUID(),
        },
        409
      );
      assert.equal((await jobById(retry.id)).status, 'cancelled');
      assert.equal((await machine('/claim', { instanceId })).job, null);
    });

    await test('Concurrent claim, start and amendment finish with one safe follow-up and no stuck queue', async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const order = await newOrder();
        const ticketId = order.kotTickets[0].id;
        const original = (await sourceJobs(ticketId))[0];
        const live = await claim(original.id);
        const receipt = await enqueueReceipt(order);
        // Recovery and amendment both need this queued row. This reproduces
        // the competing receipt/KOT/agent lock paths without any printer I/O.
        await appPool.query(
          "UPDATE print_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",
          [receipt.id]
        );
        const removed = order.items.find(
          (item) => item.notes === 'REMOVE ORIGINAL LINE'
        );
        const results = await Promise.allSettled([
          machine('/claim', { instanceId }),
          machine(
            `/jobs/${live.id}/start`,
            { leaseToken: live.leaseToken },
            [200, 409]
          ),
          amend(
            order,
            inputFor(order, [removed.id], 'Concurrent guest cancellation')
          ),
        ]);
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
        }
        const old = await jobById(original.id);
        assert.equal(old.html, original.html);
        assert.equal((await jobById(receipt.id)).status, 'cancelled');
        const followUps = (await sourceJobs(ticketId)).filter(
          (job) => job.id !== original.id
        );
        assert.equal(
          followUps.length,
          1,
          'The race must enqueue exactly one replacement or removal notice.'
        );
        if (results[1].value.job?.status === 'printing') {
          assert.equal(old.status, 'printing');
          assertRemoval(followUps[0]);
          await finish(live);
        } else {
          assert.equal(old.status, 'cancelled');
          assert.equal(followUps[0].purpose, 'normal');
          assert.match(followUps[0].html, /UPDATED KOT/);
          assert.equal(rowCount(followUps[0].html), 2);
          await machine(
            `/jobs/${live.id}/start`,
            { leaseToken: live.leaseToken },
            409
          );
        }
        await consume(followUps[0].id);
        assert.equal((await machine('/claim', { instanceId })).job, null);
      }
    });

    await test('A sent KOT produces one cancellation-only notice and notice acknowledgement is idempotent', async () => {
      const order = await newOrder();
      const ticketId = order.kotTickets[0].id;
      const original = (await sourceJobs(ticketId))[0];
      await consume(original.id);
      const removed = order.items.find(
        (item) => item.notes === 'REMOVE ORIGINAL LINE'
      );
      const input = inputFor(
        order,
        [removed.id],
        'Already prepared dish was cancelled'
      );
      await amend(order, input);
      await amend(order, input);
      const notices = (await sourceJobs(ticketId)).filter(
        (job) => job.purpose === 'removal'
      );
      assert.equal(notices.length, 1);
      assertRemoval(notices[0]);
      assert.match(notices[0].html, /Already prepared dish was cancelled/);
      assert.doesNotMatch(notices[0].html, /KEEP ORIGINAL LINE/);
      const notice = await consume(notices[0].id);
      await finish(notice);
      assert.equal((await jobById(notice.id)).status, 'sent');
    });

    await test('Printing and uncertain originals remain untouched while each edit gets a removal notice', async () => {
      for (const originalStatus of ['printing', 'uncertain']) {
        const order = await newOrder();
        const ticketId = order.kotTickets[0].id;
        const original = (await sourceJobs(ticketId))[0];
        const live = await claim(original.id);
        await start(live);
        if (originalStatus === 'uncertain') await finish(live, 'uncertain');
        const item = order.items.find(
          (line) => line.notes === 'REMOVE ORIGINAL LINE'
        );
        await amend(order, inputFor(order, [item.id]));
        assert.equal(
          (await jobById(original.id)).status,
          originalStatus,
          'A possibly delivered print cannot be recalled.'
        );
        const notices = (await sourceJobs(ticketId)).filter(
          (job) => job.purpose === 'removal'
        );
        assert.equal(notices.length, 1);
        assertRemoval(notices[0]);
        if (originalStatus === 'printing') await finish(live);
        await consume(notices[0].id);
      }
    });

    await test('A removal notice remains printable when its entire original batch is removed and another batch stays active', async () => {
      let order = await newOrder(['REMOVE ENTIRE FIRST BATCH']);
      const originalTicketId = order.kotTickets[0].id;
      await consume((await sourceJobs(originalTicketId))[0].id);
      order = await admin.call('POST', `/orders/${order.id}/items`, {
        items: [
          { menuItemId: menu.id, quantity: 1, notes: 'KEEP LATER BATCH' },
        ],
        idempotencyKey: randomUUID(),
      });
      const newTicket = order.kotTickets.find(
        (ticket) => ticket.id !== originalTicketId
      );
      assert.ok(newTicket);
      await consume((await sourceJobs(newTicket.id))[0].id);
      const removed = order.items.find(
        (item) => item.notes === 'REMOVE ENTIRE FIRST BATCH'
      );
      const updated = await amend(
        order,
        inputFor(order, [removed.id], 'First batch cancelled, keep later batch')
      );
      assert.equal(updated.items.length, 1);
      assert.equal(
        updated.kotTickets.find((ticket) => ticket.id === originalTicketId)
          .status,
        'cancelled'
      );
      const noticeRow = (await sourceJobs(originalTicketId)).find(
        (job) => job.purpose === 'removal'
      );
      assertRemoval(noticeRow);
      // claim invokes recovery: it must not treat the cancellation notice as
      // stale food-preparation output just because its source batch is cancelled.
      await consume(noticeRow.id);
      assert.equal((await jobById(noticeRow.id)).status, 'sent');
    });

    await test('Removal notices retain their own snapshot across later edits and support explicit safe reprint', async () => {
      let order = await newOrder([
        'REMOVE FIRST',
        'REMOVE SECOND',
        'KEEP THIRD',
      ]);
      const ticketId = order.kotTickets[0].id;
      await consume((await sourceJobs(ticketId))[0].id);
      const firstId = order.items.find(
        (item) => item.notes === 'REMOVE FIRST'
      ).id;
      order = await amend(
        order,
        inputFor(order, [firstId], 'First separate cancellation')
      );
      const firstNotice = (await sourceJobs(ticketId)).find(
        (job) => job.purpose === 'removal'
      );
      await consume(firstNotice.id);
      const secondId = order.items.find(
        (item) => item.notes === 'REMOVE SECOND'
      ).id;
      await amend(
        order,
        inputFor(order, [secondId], 'Second separate cancellation')
      );
      const secondNotice = (await sourceJobs(ticketId)).find(
        (job) => job.purpose === 'removal' && job.id !== firstNotice.id
      );
      assertRemoval(secondNotice);
      assert.match(secondNotice.html, /Second separate cancellation/);
      assert.doesNotMatch(secondNotice.html, /First separate cancellation/);
      await consume(secondNotice.id);
      const retry = (
        await admin.call(
          'POST',
          `/printing/jobs/${firstNotice.id}/retry`,
          {
            reason: 'Reprint a specific cancellation notice',
            requestKey: randomUUID(),
          },
          201
        )
      ).job;
      const frozen = await jobById(retry.id);
      assertRemoval(frozen);
      assert.match(frozen.html, /REPRINT/);
      assert.match(frozen.html, /First separate cancellation/);
      assert.doesNotMatch(frozen.html, /Second separate cancellation/);
      await consume(retry.id);
    });

    await test('An order with no queued original gets a removal notice after automatic printing is enabled', async () => {
      const configured = await admin.call('GET', '/printing/settings');
      await admin.call('PUT', '/printing/settings', {
        ...configured,
        autoPrintKot: false,
      });
      const order = await newOrder();
      const ticketId = order.kotTickets[0].id;
      assert.equal((await sourceJobs(ticketId)).length, 0);
      await admin.call('PUT', '/printing/settings', {
        ...configured,
        autoPrintKot: true,
      });
      const removed = order.items.find(
        (item) => item.notes === 'REMOVE ORIGINAL LINE'
      );
      await amend(order, inputFor(order, [removed.id]));
      const jobs = await sourceJobs(ticketId);
      assert.equal(jobs.length, 1);
      assertRemoval(jobs[0]);
      await consume(jobs[0].id);
      assert.equal((await machine('/claim', { instanceId })).job, null);
    });
  } finally {
    // Leave the harness in its original printing mode; remove the test key even
    // if an assertion fails. Revocation safely resolves any remaining claims.
    if (agent) {
      await admin.call('PUT', '/printing/settings', {
        ...originalSettings,
        autoPrintKot: false,
      });
      await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
    }
  }
}
