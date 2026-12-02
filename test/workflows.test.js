import test from 'node:test';
import assert from 'node:assert/strict';
import { schemas } from '../src/shared/validation.js';
import { escapeHtml, renderEBill } from '../src/modules/orders/e-bill.js';
const uuid = '11111111-1111-4111-8111-111111111111';
test('held drafts can be incomplete but sending requires a table and items', () => {
  const held = {
    type: 'dine_in',
    items: [],
    discountCents: 0,
    idempotencyKey: uuid,
  };
  assert.equal(schemas.draft.safeParse(held).success, true);
  assert.equal(schemas.order.safeParse(held).success, false);
  assert.equal(
    schemas.draftUpdate.safeParse({ type: 'dine_in', items: [], revision: 1 })
      .success,
    true
  );
  assert.equal(
    schemas.draftUpdate.safeParse({ type: 'dine_in', items: [] }).success,
    false
  );
  assert.equal(schemas.revision.safeParse({ revision: 0 }).success, false);
});
test('order and draft mutations reject client prices and malformed idempotency keys', () => {
  const base = {
    type: 'takeaway',
    items: [{ menuItemId: uuid, quantity: 1 }],
    idempotencyKey: uuid,
  };
  assert.equal(
    schemas.draft.safeParse({ ...base, totalCents: 1 }).success,
    false
  );
  assert.equal(
    schemas.append.safeParse({ items: base.items, idempotencyKey: uuid })
      .success,
    true
  );
  assert.equal(
    schemas.append.safeParse({
      items: base.items,
      idempotencyKey: 'not-a-uuid',
    }).success,
    false
  );
  assert.equal(
    schemas.append.safeParse({
      items: [{ ...base.items[0], unitPriceCents: 1 }],
    }).success,
    false
  );
});
test('history validates calendar dates, pagination bounds, staff filters and range order', () => {
  assert.deepEqual(
    schemas.history.parse({
      page: '2',
      pageSize: '10',
      assignedTo: 'unassigned',
    }),
    { page: 2, pageSize: 10, assignedTo: 'unassigned' }
  );
  for (const query of [
    { page: '0' },
    { pageSize: '101' },
    { from: '2026-02-30' },
    { from: '2026-05-04', to: '2026-05-03' },
    { assignedTo: 'not-a-user' },
    { paymentStatus: 'pending' },
  ])
    assert.equal(schemas.history.safeParse(query).success, false);
});
test('metadata requires a known change and discount adjustment requires a reason', () => {
  assert.equal(schemas.metadata.safeParse({}).success, false);
  assert.equal(
    schemas.metadata.safeParse({
      customerId: null,
      assignedTo: null,
      notes: 'Updated',
    }).success,
    true
  );
  assert.equal(schemas.metadata.safeParse({ totalCents: 1 }).success, false);
  assert.equal(
    schemas.discount.safeParse({ discountCents: 100, reason: '' }).success,
    false
  );
  assert.equal(
    schemas.discount.safeParse({
      discountCents: 100,
      reason: 'Service recovery',
    }).success,
    true
  );
});
test('electronic bills escape customer, restaurant and item content', () => {
  const attack = '<img src=x onerror="alert(1)">';
  assert.equal(escapeHtml('<script>"&\''), '&lt;script&gt;&quot;&amp;&#39;');
  const html = renderEBill(
    {
      number: 1,
      type: 'takeaway',
      paymentStatus: 'unpaid',
      createdAt: '2026-11-15T10:00:00Z',
      customerName: attack,
      customerAddress: attack,
      notes: attack,
      items: [
        {
          name: attack,
          quantity: 1,
          unitPriceCents: 100,
          totalCents: 100,
          notes: attack,
        },
      ],
      payments: [],
      subtotalCents: 100,
      discountCents: 0,
      taxCents: 5,
      totalCents: 105,
    },
    { restaurantName: attack, address: attack, phone: '', gstNumber: '' }
  );
  assert.equal(html.includes(attack), false);
  assert.equal(html.includes('<script'), false);
  assert.ok(html.includes('&lt;img'));
  assert.ok(html.includes('Bill #1'));
});
