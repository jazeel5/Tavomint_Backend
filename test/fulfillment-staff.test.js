import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:1/unused';
const { fulfillmentStaffSchemas } =
  await import('../src/modules/fulfillment/fulfillment-staff.routes.js');
const profile = {
  name: 'Delivery colleague',
  phone: '+91 98765 43210',
  idempotencyKey: '9bb7d54b-c3ad-4b3d-9355-7053e0ac98f4',
};

test('delivery staff creation accepts contact details without login or payroll input', () => {
  assert.deepEqual(
    fulfillmentStaffSchemas.create.parse({
      ...profile,
      name: ' Delivery colleague ',
    }),
    profile
  );
  assert.equal(
    fulfillmentStaffSchemas.create.parse({
      name: 'Courier',
      idempotencyKey: profile.idempotencyKey,
    }).phone,
    ''
  );
  for (const prohibited of [
    { name: 'Courier\u0000name' },
    { linkedUserId: profile.idempotencyKey },
    { email: 'courier@example.test' },
    { password: 'example-only-password' },
    { role: 'admin' },
    { monthlySalaryCents: 100000 },
    { active: false },
  ])
    assert.equal(
      fulfillmentStaffSchemas.create.safeParse({ ...profile, ...prohibited })
        .success,
      false
    );
});

test('historical staff listing is opt-in and rejects ambiguous query values', () => {
  assert.equal(fulfillmentStaffSchemas.list.parse({}).includeInactive, '0');
  assert.equal(
    fulfillmentStaffSchemas.list.parse({ includeInactive: '1' })
      .includeInactive,
    '1'
  );
  for (const includeInactive of [true, 1, '', 'true', ['0', '1'], {}])
    assert.equal(
      fulfillmentStaffSchemas.list.safeParse({ includeInactive }).success,
      false
    );
  assert.equal(
    fulfillmentStaffSchemas.list.safeParse({ salary: '1' }).success,
    false
  );
});
