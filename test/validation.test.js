import test from 'node:test';
import assert from 'node:assert/strict';
import { schemas } from '../src/shared/validation.js';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:1/unused';
const { operationsSchemas } =
  await import('../src/modules/operations/operations.routes.js');
const { guestOrderSchema } =
  await import('../src/modules/guest/guest.routes.js');
const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
const order = {
  type: 'takeaway',
  items: [{ menuItemId: firstId, quantity: 1 }],
  idempotencyKey: secondId,
};

test('all contact entry points preserve optional blanks and reject malformed phone numbers', () => {
  const entries = [
    [schemas.customer, { name: 'Guest' }, 'phone'],
    [
      schemas.settings,
      {
        restaurantName: 'Restaurant',
        address: '',
        gstNumber: '',
        currency: 'INR',
        taxRateBps: 500,
      },
      'phone',
    ],
    [
      operationsSchemas.reservation,
      {
        guestName: 'Guest',
        partySize: 2,
        startAt: '2026-11-16T19:30:00+05:30',
      },
      'phone',
    ],
    [operationsSchemas.supplier, { name: 'Supplier' }, 'phone'],
    [
      guestOrderSchema,
      { clientKey: firstId, items: order.items },
      'guestPhone',
    ],
  ];
  for (const [schema, base, field] of entries) {
    for (const value of [
      '',
      '   ',
      '9876543210',
      '+91 (987) 654-3210',
      '020.1234.5678',
    ])
      assert.equal(
        schema.safeParse({ ...base, [field]: value }).success,
        true,
        value
      );
    for (const value of [
      'call tomorrow',
      '123',
      '1234567890123456',
      '1234567 ext 9',
      '123+4567',
      '9'.repeat(31),
    ]) {
      const result = schema.safeParse({ ...base, [field]: value });
      assert.equal(result.success, false, value);
      assert.ok(result.error.issues.some((issue) => issue.path[0] === field));
    }
  }
});

test('customer and supplier emails normalize consistently while accepting optional whitespace', () => {
  for (const schema of [schemas.customer, operationsSchemas.supplier]) {
    assert.equal(
      schema.parse({ name: 'Guest', email: ' User@Example.com ' }).email,
      'user@example.com'
    );
    assert.equal(schema.parse({ name: 'Guest', email: '   ' }).email, '');
    assert.equal(
      schema.safeParse({ name: 'Guest', email: 'not an email' }).success,
      false
    );
    assert.equal(
      schema.safeParse({
        name: 'Guest',
        email: `${'x'.repeat(195)}@example.com`,
      }).success,
      false
    );
  }
});

test('blank names and item icons fail before writes; recipe duplication reports the recipe field', () => {
  assert.equal(schemas.customer.safeParse({ name: '   ' }).success, false);
  const menu = {
    name: 'Rice',
    categoryId: firstId,
    priceCents: 10000,
    isVeg: true,
    available: true,
    emoji: '🍚',
  };
  assert.equal(
    schemas.menu.safeParse({ ...menu, emoji: '   ' }).success,
    false
  );
  const result = schemas.menu.safeParse({
    ...menu,
    recipe: [
      { inventoryId: secondId, quantity: 1 },
      { inventoryId: secondId, quantity: 2 },
    ],
  });
  assert.equal(result.success, false);
  assert.deepEqual(result.error.issues[0].path, ['recipe']);
});

test('new passwords reject whitespace padding and unchanged values without altering valid password bytes', () => {
  for (const newPassword of [
    ' '.repeat(12),
    '  too-short  ',
    'current-password',
  ])
    assert.equal(
      schemas.password.safeParse({
        currentPassword: 'current-password',
        newPassword,
      }).success,
      false
    );
  const valid = {
    currentPassword: 'current-password',
    newPassword: '  a different password  ',
  };
  assert.deepEqual(schemas.password.parse(valid), valid);
});

test('history pagination rejects repeated and non-decimal parameters rather than coercing them', () => {
  for (const value of [
    ['2'],
    ['1', '2'],
    true,
    null,
    '',
    '1e2',
    '0x10',
    '2.5',
    'Infinity',
  ])
    for (const field of ['page', 'pageSize'])
      assert.equal(
        schemas.history.safeParse({ [field]: value }).success,
        false,
        `${field}: ${JSON.stringify(value)}`
      );
  assert.deepEqual(schemas.history.parse({ page: '2', pageSize: 10 }), {
    page: 2,
    pageSize: 10,
  });
});

test('drafts retain incomplete dine-in support while rejecting incompatible table and discount choices', () => {
  assert.equal(
    schemas.draft.safeParse({ ...order, type: 'dine_in', items: [] }).success,
    true
  );
  for (const schema of [schemas.order, schemas.draft]) {
    assert.equal(
      schema.safeParse({ ...order, tableId: firstId }).success,
      false
    );
    assert.equal(
      schema.safeParse({ ...order, couponCode: 'WELCOME', discountCents: 100 })
        .success,
      false
    );
    assert.equal(
      schema.safeParse({ ...order, couponCode: 'code with spaces' }).success,
      false
    );
  }
  assert.equal(
    schemas.revision.safeParse({ revision: 2147483648 }).success,
    false
  );
  const update = schemas.draftUpdate.safeParse({
    type: order.type,
    items: order.items,
    revision: 1,
    tableId: firstId,
  });
  assert.equal(update.success, false);
  assert.deepEqual(update.error.issues[0].path, ['tableId']);
});

test('split and merge selections reject duplicate identifiers with useful field paths', () => {
  for (const [schema, field] of [
    [schemas.splitBill, 'itemIds'],
    [schemas.mergeBills, 'sourceOrderIds'],
  ]) {
    const base = { reason: 'Guest requested', idempotencyKey: firstId };
    assert.equal(
      schema.safeParse({ ...base, [field]: [firstId, secondId] }).success,
      true
    );
    const result = schema.safeParse({ ...base, [field]: [firstId, firstId] });
    assert.equal(result.success, false);
    assert.deepEqual(result.error.issues[0].path, [field]);
  }
});

test('settings normalize optional GST input and reject unsupported input shape', () => {
  const settings = {
    restaurantName: 'Restaurant',
    address: '',
    phone: '',
    currency: 'INR',
    taxRateBps: 500,
  };
  assert.equal(
    schemas.settings.parse({ ...settings, gstNumber: ' 29abcde1234f1z5 ' })
      .gstNumber,
    '29ABCDE1234F1Z5'
  );
  assert.equal(
    schemas.settings.parse({ ...settings, gstNumber: ' ' }).gstNumber,
    ''
  );
  for (const gstNumber of ['invalid', '1234567890123456', '12345678901234!'])
    assert.equal(
      schemas.settings.safeParse({ ...settings, gstNumber }).success,
      false
    );
});
