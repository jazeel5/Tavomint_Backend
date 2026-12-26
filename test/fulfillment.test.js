import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertFulfillmentEditable,
  assertFulfillmentTransition,
  kitchenFulfillment,
} from '../src/modules/fulfillment/fulfillment-state.js';
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:1/unused';
const { fulfillmentSchemas } =
  await import('../src/modules/fulfillment/fulfillment.routes.js');
const { orderSearchClause } =
  await import('../src/modules/orders/orders.repository.js');
const { updateFulfillment } =
  await import('../src/modules/fulfillment/fulfillment.service.js');

const order = (type, fulfillment_status, extra = {}) => ({
  type,
  fulfillment_status,
  status: 'open',
  payment_status: 'unpaid',
  ...extra,
});
const conflict = (error) => error.status === 409;
const employeeId = 'ef040ddf-4b17-4662-8626-f03b1cfbcd8c';
test('delivery completion cannot drop the assigned staff member in the same request', async () => {
  const dispatched = order('delivery', 'out_for_delivery', {
    fulfillment_revision: 2,
    delivery_employee_id: employeeId,
  });
  const db = {
    async query(sql) {
      assert.match(sql, /^SELECT (pg_advisory_xact_lock|\* FROM orders)/);
      return { rows: [dispatched] };
    },
  };
  await assert.rejects(
    updateFulfillment(
      db,
      'order',
      { expectedRevision: 2, status: 'delivered', deliveryEmployeeId: null },
      { role: 'admin' }
    ),
    (error) => error.status === 409 && /employee assigned/.test(error.message)
  );
});
test('order references and mixed text do not broaden searches to unrelated phones', () => {
  for (const reference of ['#42', 'Order #42', '# 0042']) {
    const params = ['takeaway'];
    assert.equal(orderSearchClause(params, reference), 'o.number::text=$2');
    assert.deepEqual(params, ['takeaway', '42']);
  }
  const terms = [];
  assert.doesNotMatch(orderSearchClause(terms, 'Table 2'), /regexp_replace/);
  assert.deepEqual(terms, ['%Table 2%']);
  const phone = [];
  assert.match(
    orderSearchClause(phone, '+91 (800) 555-0123'),
    /regexp_replace\(o.customer_alternate_phone/
  );
  assert.equal(phone[1], '918005550123');
});

test('an order is ready only when every live kitchen batch is ready', () => {
  for (const [counts, expected] of [
    [{}, 'new'],
    [{ opened: 3 }, 'new'],
    [{ opened: 2, preparing: 1 }, 'preparing'],
    [{ opened: 1, ready: 2 }, 'preparing'],
    [{ preparing: 1, ready: 2 }, 'preparing'],
    [{ ready: 3 }, 'ready'],
  ])
    assert.equal(kitchenFulfillment(counts), expected, JSON.stringify(counts));
});

test('delivery, takeaway and dine-in use their own handover actions', () => {
  const paths = {
    delivery: ['new', 'preparing', 'ready', 'out_for_delivery', 'delivered'],
    takeaway: ['new', 'preparing', 'ready', 'collected'],
    dine_in: ['new', 'preparing', 'ready', 'served'],
  };
  for (const [type, path] of Object.entries(paths)) {
    for (let index = 0; index < path.length - 1; index++)
      assert.doesNotThrow(() =>
        assertFulfillmentTransition(order(type, path[index]), path[index + 1])
      );
    for (const target of [
      'new',
      'out_for_delivery',
      'delivered',
      'collected',
      'served',
      'cancelled',
    ]) {
      if (target === path[3]) continue;
      assert.throws(
        () => assertFulfillmentTransition(order(type, 'ready'), target),
        conflict,
        `${type}: ready to ${target}`
      );
    }
    assert.throws(
      () => assertFulfillmentTransition(order(type, 'new'), 'ready'),
      conflict
    );
    assert.throws(
      () => assertFulfillmentTransition(order(type, 'preparing'), 'new'),
      conflict
    );
    assert.throws(
      () => assertFulfillmentTransition(order(type, path.at(-1)), 'new'),
      conflict
    );
  }
});

test('paying or posting an account bill does not complete physical fulfillment', () => {
  for (const extra of [
    { status: 'ready', payment_status: 'unpaid' },
    { status: 'completed', payment_status: 'paid' },
    { status: 'completed', payment_status: 'unpaid' },
  ]) {
    assert.doesNotThrow(() =>
      assertFulfillmentTransition(
        order('takeaway', 'ready', extra),
        'collected'
      )
    );
    assert.doesNotThrow(() =>
      assertFulfillmentTransition(
        order('delivery', 'preparing', extra),
        'ready'
      )
    );
  }
  for (const extra of [
    { status: 'cancelled' },
    { status: 'merged' },
    { status: 'completed', payment_status: 'refunded' },
  ])
    assert.throws(
      () =>
        assertFulfillmentTransition(
          order('takeaway', 'ready', extra),
          'collected'
        ),
      conflict
    );
});

test('handed-over items and bill allocation cannot be edited even while unpaid', () => {
  for (const fulfillment_status of ['new', 'preparing', 'ready'])
    assert.doesNotThrow(() =>
      assertFulfillmentEditable(order('delivery', fulfillment_status))
    );
  for (const [type, fulfillment_status] of [
    ['delivery', 'out_for_delivery'],
    ['delivery', 'delivered'],
    ['takeaway', 'collected'],
    ['dine_in', 'served'],
  ])
    assert.throws(
      () => assertFulfillmentEditable(order(type, fulfillment_status)),
      conflict
    );
});

test('fulfillment actions require a current revision and an explicit action', () => {
  for (const action of [
    { status: 'preparing' },
    { status: 'collected' },
    { deliveryEmployeeId: employeeId },
    { deliveryEmployeeId: null },
    { status: 'out_for_delivery', deliveryEmployeeId: employeeId },
  ])
    assert.equal(
      fulfillmentSchemas.update.safeParse({ expectedRevision: 1, ...action })
        .success,
      true
    );
  for (const expectedRevision of [undefined, 0, -1, 1.5, '1', 2147483648])
    assert.equal(
      fulfillmentSchemas.update.safeParse({
        expectedRevision,
        status: 'ready',
      }).success,
      false
    );
  for (const invalid of [
    {},
    { status: 'completed' },
    { deliveryEmployeeId: '' },
    { status: 'delivered', paymentStatus: 'paid' },
    { deliveryEmployeeId: employeeId, deliveryEmployeeName: 'Override' },
  ])
    assert.equal(
      fulfillmentSchemas.update.safeParse({ expectedRevision: 1, ...invalid })
        .success,
      false
    );
});

test('fulfillment filters reject malformed dates, SQL-invalid text and ambiguous pagination', () => {
  const valid = fulfillmentSchemas.query.parse({
    view: 'history',
    type: 'delivery',
    deliveryEmployeeId: employeeId,
    from: '2026-12-01',
    to: '2026-12-04',
    page: '2',
    pageSize: '50',
  });
  assert.equal(valid.page, 2);
  assert.equal(valid.pageSize, 50);
  assert.equal(
    fulfillmentSchemas.query.parse({ deliveryEmployeeId: 'unassigned' })
      .deliveryEmployeeId,
    'unassigned'
  );
  for (const invalid of [
    { from: '2026-12-04', to: '2026-12-01' },
    { from: '2026-02-30' },
    { from: '0000-01-01' },
    { to: '0000-01-01' },
    { from: ['2026-12-01', '2026-12-02'] },
    { search: '\u0000' },
    { page: '1e2' },
    { page: '1.5' },
    { page: '0' },
    { page: '1000001' },
    { page: ['1', '2'] },
    { pageSize: '101' },
    { pageSize: '' },
    { view: 'unknown' },
    { status: 'completed' },
    { type: 'pickup' },
    { deliveryEmployeeId: 'not-a-uuid' },
    { includePayroll: '1' },
  ])
    assert.equal(
      fulfillmentSchemas.query.safeParse(invalid).success,
      false,
      JSON.stringify(invalid)
    );
});
