import test from 'node:test';
import assert from 'node:assert/strict';
import { schemas } from '../src/shared/validation.js';
import { mergeCustomerContact } from '../src/modules/catalog/customer-contact.js';

const parse = (contact = {}) =>
  schemas.customer.parse({ name: 'Guest', ...contact });
const stored = {
  email: 'saved@example.test',
  alternatePhone: '+91 98765 43210',
};

test('optional customer contact accepts email, phone and blanks without changing primary phone', () => {
  for (const [input, normalized, expected] of [
    [
      ' Guest@Example.com ',
      'guest@example.com',
      { email: 'guest@example.com', alternatePhone: '' },
    ],
    [
      ' +91 (987) 654-3210 ',
      '+91 (987) 654-3210',
      { email: '', alternatePhone: '+91 (987) 654-3210' },
    ],
    [
      '020.1234.5678',
      '020.1234.5678',
      { email: '', alternatePhone: '020.1234.5678' },
    ],
    ['   ', '', { email: '', alternatePhone: '' }],
  ]) {
    const parsed = parse({ phone: ' 9123456789 ', optionalContact: input });
    assert.equal(parsed.phone, '9123456789');
    assert.equal(parsed.optionalContact, normalized);
    assert.deepEqual(mergeCustomerContact(parsed), expected);
  }
});

test('optional customer contact rejects malformed, ambiguous and overlong values', () => {
  for (const optionalContact of [
    null,
    9876543210,
    [],
    {},
    'not an email',
    'guest@example',
    '123',
    '1234567890123456',
    '1234567 ext 9',
    '123+4567',
    'guest@example.com 9876543210',
    '9'.repeat(31),
    `${'x'.repeat(195)}@example.com`,
  ]) {
    const result = schemas.customer.safeParse({
      name: 'Guest',
      optionalContact,
    });
    assert.equal(result.success, false, JSON.stringify(optionalContact));
    assert.ok(
      result.error.issues.some((issue) => issue.path[0] === 'optionalContact')
    );
  }
});

test('alternate phone uses the existing phone validation and email remains email-only', () => {
  for (const alternatePhone of ['', '   ', '9876543210', '+91 (987) 654-3210'])
    assert.equal(
      parse({ alternatePhone }).alternatePhone,
      alternatePhone.trim()
    );
  for (const alternatePhone of [
    'guest@example.com',
    '123',
    '1234567890123456',
    null,
  ]) {
    const result = schemas.customer.safeParse({
      name: 'Guest',
      alternatePhone,
    });
    assert.equal(result.success, false);
    assert.ok(
      result.error.issues.some((issue) => issue.path[0] === 'alternatePhone')
    );
  }
  assert.equal(
    schemas.customer.safeParse({ name: 'Guest', email: '9876543210' }).success,
    false
  );
  assert.equal(
    parse({ email: ' Guest@Example.com ' }).email,
    'guest@example.com'
  );
});

test('combined contact cannot be supplied together with either legacy contact field', () => {
  for (const optionalContact of ['', 'new@example.com', '9876543210']) {
    for (const legacy of [
      { email: '' },
      { email: 'old@example.com' },
      { alternatePhone: '' },
      { alternatePhone: '9123456789' },
      { email: 'old@example.com', alternatePhone: '9123456789' },
    ]) {
      const result = schemas.customer.safeParse({
        name: 'Guest',
        optionalContact,
        ...legacy,
      });
      assert.equal(result.success, false);
      assert.ok(
        result.error.issues.some((issue) => issue.path[0] === 'optionalContact')
      );
    }
  }
  assert.deepEqual(
    mergeCustomerContact(
      parse({ email: 'legacy@example.com', alternatePhone: '9123456789' })
    ),
    { email: 'legacy@example.com', alternatePhone: '9123456789' }
  );
});

test('omitted optional contact fields remain omitted so updates preserve existing data', () => {
  const parsed = parse();
  for (const key of ['email', 'alternatePhone', 'optionalContact'])
    assert.equal(Object.hasOwn(parsed, key), false, key);
  assert.deepEqual(mergeCustomerContact(parsed, stored), stored);
  assert.deepEqual(mergeCustomerContact(parsed), {
    email: '',
    alternatePhone: '',
  });
  assert.equal(parsed.phone, '');
  assert.equal(Object.hasOwn(parsed, 'address'), false);
  assert.equal(Object.hasOwn(parsed, 'notes'), false);
});

test('an explicit combined contact replaces the whole optional slot including clearing it', () => {
  for (const [optionalContact, expected] of [
    [' NEW@Example.com ', { email: 'new@example.com', alternatePhone: '' }],
    ['9123456789', { email: '', alternatePhone: '9123456789' }],
    ['', { email: '', alternatePhone: '' }],
    ['  ', { email: '', alternatePhone: '' }],
  ]) {
    const parsed = parse({ optionalContact });
    const originalParsed = structuredClone(parsed);
    const originalStored = structuredClone(stored);
    assert.deepEqual(mergeCustomerContact(parsed, stored), expected);
    assert.deepEqual(parsed, originalParsed);
    assert.deepEqual(stored, originalStored);
  }
});

test('legacy separate contact updates preserve omitted siblings and honor explicit blanks', () => {
  for (const [input, expected] of [
    [{ email: 'new@example.com' }, { ...stored, email: 'new@example.com' }],
    [{ email: '' }, { ...stored, email: '' }],
    [
      { alternatePhone: '9123456789' },
      { ...stored, alternatePhone: '9123456789' },
    ],
    [{ alternatePhone: '' }, { ...stored, alternatePhone: '' }],
    [
      { email: '', alternatePhone: '' },
      { email: '', alternatePhone: '' },
    ],
  ])
    assert.deepEqual(mergeCustomerContact(parse(input), stored), expected);
});

test('contact validation preserves existing customer text rules and rejects unknown fields', () => {
  assert.deepEqual(
    parse({
      name: ' Guest ',
      phone: ' 9123456789 ',
      address: ' Delivery entrance ',
      notes: ' Call first ',
    }),
    {
      name: 'Guest',
      phone: '9123456789',
      address: 'Delivery entrance',
      notes: 'Call first',
    }
  );
  assert.equal(
    schemas.customer.safeParse({
      name: ' ',
      optionalContact: 'guest@example.com',
    }).success,
    false
  );
  assert.equal(
    schemas.customer.safeParse({ name: 'Guest', alternate_phone: '9123456789' })
      .success,
    false
  );
});
