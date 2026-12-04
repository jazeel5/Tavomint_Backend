import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// HTTP + PostgreSQL checks run only in the main disposable integration DB.
// Agent acknowledgements are simulated; no printer sockets or LAN access.
export async function verifyKotReplacements({
  test,
  admin,
  menu,
  baseUrl,
  appPool,
}) {
  const config = await admin.call('GET', '/printing/settings');
  let agent;
  const dishes = {};
  const instanceId = randomUUID();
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
    assert.equal(
      response.status,
      expected,
      `${path}: ${result.error?.message || ''}`
    );
    return result;
  };
  const claim = async () => (await machine('/claim', { instanceId })).job;
  const start = (job, expected = 200) =>
    machine(`/jobs/${job.id}/start`, { leaseToken: job.leaseToken }, expected);
  const finish = async (job) => {
    await start(job);
    await machine(`/jobs/${job.id}/result`, {
      leaseToken: job.leaseToken,
      status: 'sent',
    });
  };
  const drain = async () => {
    let job;
    while ((job = await claim())) await finish(job);
  };
  const jobs = async (order) =>
    (
      await appPool.query(
        "SELECT * FROM print_jobs WHERE kind='kot' AND source_id=ANY($1::uuid[]) ORDER BY created_at,id",
        [order.kotTickets.map((ticket) => ticket.id)]
      )
    ).rows;
  const newOrder = () =>
    admin.call(
      'POST',
      '/orders',
      {
        type: 'takeaway',
        idempotencyKey: randomUUID(),
        items: [
          { menuItemId: dishes.old.id, quantity: 1, notes: 'CHICKEN FRY OLD' },
          { menuItemId: dishes.keep.id, quantity: 1, notes: 'ORIGINAL KEEP' },
        ],
      },
      201
    );
  const replacementInput = (order, itemId, note = 'CHICKEN TIKKA FRY NEW') => ({
    idempotencyKey: randomUUID(),
    expectedUpdatedAt: order.updatedAt,
    removals: [{ itemId, restoreStock: false }],
    additions: [
      {
        menuItemId: (note === 'FINAL CHICKEN DISH' ? dishes.final : dishes.new)
          .id,
        quantity: 1,
        notes: note,
      },
    ],
    reason: 'Guest replaced chicken fry with chicken tikka fry',
  });
  const amend = (order, input) =>
    admin.call('POST', `/orders/${order.id}/amend-items`, input);
  const preview = (sourceId) =>
    admin.call('POST', '/printing/preview', { kind: 'kot', sourceId });
  const rowCount = (html) =>
    (html.match(/class="kot-item(?: cancelled)?"/g) || []).length;
  try {
    for (const [key, name] of Object.entries({
      old: 'Replacement Chicken fry',
      new: 'Replacement Chicken tikka fry',
      keep: 'Replacement side dish',
      final: 'Final replacement dish',
    })) {
      dishes[key] = await admin.call(
        'POST',
        '/menu-items',
        {
          categoryId: menu.categoryId,
          name,
          description: '',
          priceCents: 12000,
          isVeg: false,
          available: true,
          emoji: '🍗',
          recipe: [],
        },
        201
      );
    }
    agent = await admin.call(
      'POST',
      '/printing/agents',
      { name: 'Replacement KOT simulated PC' },
      201
    );
    await admin.call('PUT', '/printing/settings', {
      ...config,
      autoPrintKot: true,
      kot: { ...config.kot, showNotes: true, showRemovedLabel: true },
    });
    await test('Replacing an already printed item creates one combined change KOT, preserves the original and reprints the same context', async () => {
      const order = await newOrder();
      const original = (await jobs(order))[0];
      await finish(await claim());
      const old = order.items.find((item) => item.notes === 'CHICKEN FRY OLD');
      const input = replacementInput(order, old.id);
      const changed = await amend(order, input);
      const queued = (await jobs(changed)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(queued.length, 1);
      const job = queued[0];
      assert.equal(job.purpose, 'normal');
      assert.equal(rowCount(job.html), 2);
      assert.match(job.html, /Replacement Chicken fry/);
      assert.match(job.html, /Replacement Chicken tikka fry/);
      assert.match(job.html, /REMOVED — DO NOT PREPARE/);
      assert.match(job.html, /NEW — PREPARE/);
      assert.doesNotMatch(job.html, /Replacement side dish/);
      assert.equal(
        (await jobs(changed)).find((value) => value.id === original.id).html,
        original.html
      );
      const ticket = changed.kotTickets.find(
        (value) => value.id === job.source_id
      );
      assert.equal(ticket.changeNotice, true);
      assert.equal(ticket.items.length, 1);
      assert.equal(ticket.changeItems.length, 2);
      assert.equal(
        ticket.changeItems.find((item) => item.id === old.id).originalKotNumber,
        order.kotTickets[0].number
      );
      assert.equal(changed.items.length, 2);
      assert.equal(changed.removedItems.length, 1);
      const html = (await preview(ticket.id)).html;
      assert.match(html, /Replacement Chicken fry/);
      assert.match(html, /Replacement Chicken tikka fry/);
      await amend(order, input);
      assert.equal(
        (await jobs(changed)).length,
        2,
        'Idempotent replay cannot queue a second change paper.'
      );
      await finish(await claim());
      const retried = (
        await admin.call(
          'POST',
          `/printing/jobs/${job.id}/retry`,
          {
            requestKey: randomUUID(),
            reason: 'Verify combined replacement copy',
          },
          201
        )
      ).job;
      const copy = await claim();
      assert.equal(copy.id, retried.id);
      assert.match(copy.html, /REPRINT/);
      assert.match(copy.html, /Replacement Chicken fry/);
      assert.match(copy.html, /Replacement Chicken tikka fry/);
      await finish(copy);
      await assert.rejects(
        appPool.query(
          "UPDATE kot_change_items SET action='prepare' WHERE ticket_id=$1",
          [ticket.id]
        ),
        (error) => error.code === '23514'
      );
    });
    await test('Replacing a claimed original carries unprinted remaining food into one change KOT and invalidates the old lease', async () => {
      const order = await newOrder();
      const originalClaim = await claim();
      const originalHtml = originalClaim.html;
      const changed = await amend(
        order,
        replacementInput(
          order,
          order.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
        )
      );
      const all = await jobs(changed);
      assert.equal(all.filter((job) => job.status === 'queued').length, 1);
      assert.equal(
        all.find((job) => job.id === originalClaim.id).status,
        'cancelled'
      );
      assert.equal(
        all.find((job) => job.id === originalClaim.id).html,
        originalHtml
      );
      await start(originalClaim, 409);
      const duplicate = await admin.call(
        'POST',
        '/printing/jobs',
        {
          kind: 'kot',
          sourceId: order.kotTickets[0].id,
          requestKey: randomUUID(),
        },
        409
      );
      assert.equal(duplicate.error.code, 'PRINT_DUPLICATE');
      const combined = await claim();
      assert.equal(rowCount(combined.html), 3);
      assert.match(combined.html, /Replacement side dish/);
      const ticket = changed.kotTickets.find((value) => value.changeNotice);
      assert.equal(ticket.items.length, 1);
      assert.equal(
        ticket.changeItems.filter((item) => item.changeAction === 'prepare')
          .length,
        1
      );
      // Remove that carried original after the combined document was claimed.
      const kept = changed.items.find((item) => item.notes === 'ORIGINAL KEEP');
      const next = await amend(changed, {
        idempotencyKey: randomUUID(),
        expectedUpdatedAt: changed.updatedAt,
        additions: [],
        removals: [{ itemId: kept.id, restoreStock: false }],
        reason: 'Guest also removed the pending original dish',
      });
      await start(combined, 409);
      const currentJobs = await jobs(next);
      assert.equal(
        currentJobs.filter((job) => job.status === 'queued').length,
        1
      );
      const updated = await claim();
      assert.equal(rowCount(updated.html), 3);
      assert.equal(
        (updated.html.match(/class="kot-item cancelled"/g) || []).length,
        2
      );
      assert.match(updated.html, /Replacement Chicken tikka fry/);
      await admin.call(
        'POST',
        `/printing/jobs/${combined.id}/retry`,
        {
          requestKey: randomUUID(),
          reason: 'Must not restore stale preparation instructions',
        },
        409
      );
      await finish(updated);
      assert.equal(await claim(), null);
    });
    await test('Repeated replacements before first printing keep one complete change paper without resurrecting superseded additions', async () => {
      const order = await newOrder();
      const first = await amend(
        order,
        replacementInput(
          order,
          order.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
        )
      );
      const previous = await claim();
      const second = await amend(
        first,
        replacementInput(
          first,
          first.items.find((item) => item.notes === 'CHICKEN TIKKA FRY NEW').id,
          'FINAL CHICKEN DISH'
        )
      );
      await start(previous, 409);
      const pending = (await jobs(second)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(pending.length, 1);
      const current = await claim();
      assert.equal(rowCount(current.html), 4);
      assert.equal(
        (current.html.match(/class="kot-item cancelled"/g) || []).length,
        2
      );
      assert.match(current.html, /Replacement Chicken fry/);
      assert.match(current.html, /Replacement Chicken tikka fry/);
      assert.match(current.html, /Final replacement dish/);
      assert.match(current.html, /Replacement side dish/);
      await finish(current);
    });
    await test('Removing the new line before printing still prepares carried originals and crosses out both removed dishes', async () => {
      const original = await newOrder();
      const changed = await amend(
        original,
        replacementInput(
          original,
          original.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
        )
      );
      const pending = await claim();
      const next = await amend(changed, {
        idempotencyKey: randomUUID(),
        expectedUpdatedAt: changed.updatedAt,
        additions: [],
        removals: [
          {
            itemId: changed.items.find(
              (item) => item.notes === 'CHICKEN TIKKA FRY NEW'
            ).id,
            restoreStock: false,
          },
        ],
        reason: 'Remove replacement before any kitchen printing',
      });
      await start(pending, 409);
      const queued = (await jobs(next)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(queued.length, 1);
      assert.equal(queued[0].purpose, 'normal');
      const paper = await claim();
      assert.equal(rowCount(paper.html), 3);
      assert.equal(
        (paper.html.match(/class="kot-item cancelled"/g) || []).length,
        2
      );
      assert.match(paper.html, /Replacement side dish/);
      assert.doesNotMatch(paper.html, /<p class="flag">CANCELLED<\/p>/);
      assert.doesNotMatch(paper.html, /REMOVAL NOTICE — DO NOT PREPARE/);
      const ticket = next.kotTickets.find((value) => value.changeNotice);
      assert.equal(ticket.items.filter((item) => !item.voidedAt).length, 0);
      assert.equal(
        ticket.changeItems.filter((item) => item.changeAction === 'prepare')
          .length,
        1
      );
      await finish(paper);
      assert.equal(await claim(), null);
    });
    await test('A cross-kitchen replacement preserves unprinted old-kitchen food on a context-only paper and isolates new preparation', async () => {
      const station = await admin.call(
        'POST',
        '/kitchens',
        { name: 'Replacement grill kitchen', printerKey: 'replacement_grill' },
        201
      );
      const grilled = await admin.call(
        'POST',
        '/menu-items',
        {
          categoryId: menu.categoryId,
          name: 'Replacement grilled chicken',
          description: '',
          priceCents: 15000,
          isVeg: false,
          available: true,
          emoji: '🍗',
          recipe: [],
          kitchenId: station.id,
        },
        201
      );
      const original = await newOrder();
      const oldClaim = await claim();
      const input = replacementInput(
        original,
        original.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
      );
      input.additions = [{ menuItemId: grilled.id, quantity: 1 }];
      const changed = await amend(original, input);
      await start(oldClaim, 409);
      const pending = (await jobs(changed)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(pending.length, 2);
      const oldKitchen = await claim();
      assert.equal(oldKitchen.printerKey, 'kot');
      assert.equal(rowCount(oldKitchen.html), 2);
      assert.match(oldKitchen.html, /Replacement Chicken fry/);
      assert.match(oldKitchen.html, /Replacement side dish/);
      assert.doesNotMatch(oldKitchen.html, /Replacement grilled chicken/);
      assert.doesNotMatch(oldKitchen.html, /REMOVAL NOTICE — DO NOT PREPARE/);
      const contextual = changed.kotTickets.find(
        (ticket) => ticket.changeNotice && ticket.printerKey === 'kot'
      );
      assert.equal(contextual.items.length, 0);
      assert.equal(
        contextual.changeItems.filter((item) => item.changeAction === 'prepare')
          .length,
        1
      );
      await finish(oldKitchen);
      const newKitchen = (
        await machine('/claim', {
          instanceId,
          printerKeys: [station.printerKey],
        })
      ).job;
      assert.equal(newKitchen.printerKey, station.printerKey);
      assert.equal(rowCount(newKitchen.html), 1);
      assert.match(newKitchen.html, /Replacement grilled chicken/);
      assert.match(newKitchen.html, /NEW — PREPARE/);
      assert.doesNotMatch(newKitchen.html, /Replacement side dish/);
      assert.doesNotMatch(newKitchen.html, /Replacement Chicken fry/);
      await finish(newKitchen);
      assert.equal(await claim(), null);
    });
    await test('Cancelling a carried split bill invalidates a combined change claim and old retries', async () => {
      const original = await newOrder();
      const changed = await amend(
        original,
        replacementInput(
          original,
          original.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
        )
      );
      const pending = await claim();
      const split = await admin.call('POST', `/orders/${changed.id}/split`, {
        itemIds: [
          changed.items.find((item) => item.notes === 'ORIGINAL KEEP').id,
        ],
        idempotencyKey: randomUUID(),
        reason: 'Separate carried food before cancellation',
      });
      await admin.call('POST', `/orders/${split.split.id}/cancel`, {
        reason: 'Guest cancelled carried food',
      });
      await start(pending, 409);
      await admin.call(
        'POST',
        `/printing/jobs/${pending.id}/retry`,
        {
          requestKey: randomUUID(),
          reason: 'Cannot retry cancelled carried food',
        },
        409
      );
      assert.equal(await claim(), null);
    });
    await test('Removing a new item after its combined change paper printed sends only that removal, never earlier additions', async () => {
      const original = await newOrder();
      await finish(await claim());
      const changed = await amend(
        original,
        replacementInput(
          original,
          original.items.find((item) => item.notes === 'CHICKEN FRY OLD').id
        )
      );
      await finish(await claim());
      const next = await amend(changed, {
        idempotencyKey: randomUUID(),
        expectedUpdatedAt: changed.updatedAt,
        additions: [],
        removals: [
          {
            itemId: changed.items.find(
              (item) => item.notes === 'CHICKEN TIKKA FRY NEW'
            ).id,
            restoreStock: false,
          },
        ],
        reason: 'Cancel the replacement only',
      });
      const queued = (await jobs(next)).filter(
        (job) => job.status === 'queued'
      );
      assert.equal(queued.length, 1);
      assert.equal(queued[0].purpose, 'removal');
      assert.equal(rowCount(queued[0].html), 1);
      assert.match(queued[0].html, /Replacement Chicken tikka fry/);
      assert.doesNotMatch(queued[0].html, /Replacement Chicken fry/);
      assert.doesNotMatch(queued[0].html, /NEW — PREPARE/);
      await drain();
    });
  } finally {
    await admin.call('PUT', '/printing/settings', {
      ...config,
      autoPrintKot: false,
    });
    if (agent) await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
    if (!config.autoPrintKot)
      await admin.call('PUT', '/printing/settings', config);
  }
}
