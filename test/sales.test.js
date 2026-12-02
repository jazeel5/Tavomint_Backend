import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ||=
  'postgresql://test:test@127.0.0.1:1/poss_unit_only';
const { salesFilters, salesCsv } =
  await import('../src/modules/sales/sales.routes.js');

const dates = { from: '2026-11-01', to: '2026-11-19' };
test('item-sales filters normalize optional fields and use bounded pagination', () => {
  assert.deepEqual(salesFilters({ ...dates, q: '  Pepsi  ' }), {
    ...dates,
    q: 'Pepsi',
    categoryId: null,
    serviceType: null,
    page: 1,
    pageSize: 25,
  });
  assert.equal(salesFilters({ ...dates, page: '2', pageSize: '100' }).page, 2);
  assert.equal(salesFilters({ ...dates, categoryId: '' }).categoryId, null);
  assert.equal(salesFilters({ ...dates, serviceType: '' }).serviceType, null);
  for (const serviceType of ['dine_in', 'takeaway', 'delivery'])
    assert.equal(
      salesFilters({ ...dates, serviceType }).serviceType,
      serviceType
    );
});

test('item-sales filters reject ambiguous query arrays, invalid IDs and unsafe page sizes', () => {
  for (const input of [
    { q: ['Pepsi', 'Cola'] },
    { q: { text: 'Pepsi' } },
    { q: 'a'.repeat(121) },
    { q: 'Pepsi\u0000' },
    { categoryId: 'not-a-uuid' },
    { categoryId: ['351d0f74-364d-4151-9edc-c970bf0c3c65'] },
    { serviceType: 'dine-in' },
    { page: '0' },
    { page: '-1' },
    { page: '1.5' },
    { page: '1e2' },
    { page: ['1', '2'] },
    { page: '1000001' },
    { pageSize: '0' },
    { pageSize: '101' },
    { pageSize: '9999999999999999999' },
    { search: 'Pepsi' },
  ])
    assert.throws(() => salesFilters({ ...dates, ...input }));
});

test('item-sales date ranges reject impossible, reversed and excessive dates', () => {
  for (const input of [
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-11-20', to: '2026-11-19' },
    { from: '2025-01-01', to: '2026-01-03' },
    { from: ['2026-11-01'], to: '2026-11-19' },
    { from: '0000-01-01', to: '0000-01-02' },
  ])
    assert.throws(() => salesFilters(input));
  assert.equal(
    salesFilters({ from: '2025-01-01', to: '2026-01-02' }).to,
    '2026-01-02'
  );
});

test('item-sales CSV labels money units and escapes user-controlled names safely', () => {
  const csv = salesCsv([
    {
      menuItemId: '351d0f74-364d-4151-9edc-c970bf0c3c65',
      itemName: '=HYPERLINK("bad")',
      shortCode: null,
      categoryId: '351d0f74-364d-4151-9edc-c970bf0c3c65',
      categoryName: 'Drinks, cold',
      historicalNames: ['@formula', 'Pepsi'],
      quantity: 3,
      ordersCount: 2,
      itemSalesCents: 12345,
    },
  ]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('Item sales before order discount and tax (INR)'));
  assert.ok(csv.includes('"\'=HYPERLINK(""bad"")"'));
  assert.ok(csv.includes('"Drinks, cold"'));
  assert.ok(csv.includes('"\'@formula | Pepsi"'));
  assert.ok(csv.endsWith('"3","2","123.45"\r\n'));
});

test('empty item-sales CSV still has a complete header', () => {
  const csv = salesCsv([]);
  assert.equal(csv.split('\r\n').length, 2);
  assert.ok(csv.includes('Units sold (all variants)'));
});

test('item-sales CSV retains menu items with no sales and no historical names', () => {
  const csv = salesCsv([
    {
      menuItemId: '351d0f74-364d-4151-9edc-c970bf0c3c65',
      itemName: 'Chicken Biryani',
      shortCode: 'BIR01',
      categoryId: '351d0f74-364d-4151-9edc-c970bf0c3c65',
      categoryName: 'Rice dishes',
      historicalNames: [],
      quantity: 0,
      ordersCount: 0,
      itemSalesCents: 0,
    },
  ]);
  assert.ok(csv.includes('"Chicken Biryani","BIR01"'));
  assert.ok(csv.endsWith('"Rice dishes","","0","0","0.00"\r\n'));
  assert.equal(csv.split('\r\n').length, 3);
});
