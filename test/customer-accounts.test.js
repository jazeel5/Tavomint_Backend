import test from 'node:test';
import assert from 'node:assert/strict';
import {
  customerAccountSchemas,
  assertCollection,
} from '../src/modules/customer-accounts/customer-accounts.routes.js';
import { creditView } from '../src/modules/customer-accounts/customer-accounts.repository.js';
import { renderEBill } from '../src/modules/orders/e-bill.js';
const uuid = '11111111-1111-4111-8111-111111111111';
test('credit receipts accept real payment methods and reject zero, forged totals and invalid dates', () => {
  for (const method of ['cash', 'card', 'upi', 'bank'])
    assert.equal(
      customerAccountSchemas.receipt.parse({
        orderId: uuid,
        amountCents: 1,
        method,
        idempotencyKey: uuid,
      }).method,
      method
    );
  for (const amountCents of [0, -1, 1.5, 2147483648])
    assert.equal(
      customerAccountSchemas.receipt.safeParse({
        orderId: uuid,
        amountCents,
        method: 'cash',
        idempotencyKey: uuid,
      }).success,
      false
    );
  assert.equal(
    customerAccountSchemas.post.safeParse({
      idempotencyKey: uuid,
      dueOn: '2026-02-30',
    }).success,
    false
  );
  assert.equal(
    customerAccountSchemas.post.safeParse({
      idempotencyKey: uuid,
      totalCents: 1,
    }).success,
    false
  );
  assert.equal(
    customerAccountSchemas.void.safeParse({ idempotencyKey: uuid, reason: '' })
      .success,
    false
  );
});
test('collection arithmetic rejects overpayment before any payment or cash entry', () => {
  assert.doesNotThrow(() => assertCollection(300, 1000));
  assert.doesNotThrow(() => assertCollection(1000, 1000));
  for (const value of [1001, 0, -1, 1.1, Infinity, '100'])
    assert.throws(() => assertCollection(value, 1000), /outstanding balance/);
});
test('credit balances only remain due while an account bill is open', () => {
  for (const status of ['open', 'paid', 'void', 'refunded']) {
    const view = creditView({
      orderNumber: '3',
      totalCents: 1000,
      collectedCents: '250',
      status,
    });
    assert.equal(view.outstandingCents, status === 'open' ? 750 : 0);
    assert.equal(view.collectedCents, 250);
    assert.equal(view.orderNumber, 3);
  }
});
test('e-bills display account balances while escaping the due-date text', () => {
  const html = renderEBill(
    {
      number: 1,
      type: 'takeaway',
      paymentStatus: 'unpaid',
      createdAt: new Date().toISOString(),
      items: [],
      payments: [],
      subtotalCents: 1000,
      discountCents: 0,
      taxCents: 0,
      totalCents: 1000,
      accountBill: {
        status: 'open',
        collectedCents: 250,
        outstandingCents: 750,
        dueOn: '<script>',
      },
    },
    { restaurantName: 'Test', address: '', phone: '' }
  );
  assert.ok(html.includes('Outstanding:'));
  assert.ok(html.includes('Collected:'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal(html.includes('<script>'), false);
});
