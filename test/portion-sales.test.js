import test from 'node:test';
import assert from 'node:assert/strict';
import {
  portionSalesCsv,
  portionSalesReport,
} from '../src/modules/sales/portion-sales.js';

test('portion CSV shows exact per-size and combined equivalents and neutralizes spreadsheet formulas', () => {
  const csv = portionSalesCsv([
    {
      menuItemId: 'dish-1',
      itemName: '=Mandi',
      categoryName: 'Mandi, chicken',
      historicalNames: ['Chicken Mandi'],
      qtrQuantity: 20,
      halfQuantity: 16,
      fullQuantity: 3,
      fullEquivalent: 16,
      unconvertedQuantity: 2,
      unconvertedPortions: [{ name: 'Standard', quantity: 2 }],
      complimentaryQuantity: 1,
      ordersCount: 4,
    },
  ]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"\'=Mandi","Mandi, chicken"'));
  assert.ok(
    csv.includes('"20","5","16","8","3","16","2","Standard: 2","1","4"')
  );
  assert.ok(csv.includes('Complimentary units (excluded)'));
});

test('empty portion export retains headers and report pagination/export keeps filters parameterized', async () => {
  assert.equal(portionSalesCsv([]).split('\r\n').length, 2);
  const filters = {
    from: '2033-01-01',
    to: '2033-01-31',
    q: "a' OR true",
    categoryId: null,
    serviceType: 'delivery',
    page: 3,
    pageSize: 25,
  };
  const calls = [];
  const db = {
    query: async (sql, parameters) => {
      calls.push({ sql, parameters });
      return {
        rows: [{ summary: { fullEquivalent: 0 }, items: [], totalItems: 51 }],
      };
    },
  };
  const paginated = await portionSalesReport(db, filters);
  assert.deepEqual(calls[0].parameters, [
    filters.from,
    filters.to,
    filters.q,
    null,
    'delivery',
    25,
    50,
  ]);
  assert.ok(!calls[0].sql.includes(filters.q));
  assert.equal(paginated.pagination.totalPages, 3);
  assert.equal(paginated.basis, 'paid');
  await portionSalesReport(db, filters, { allRows: true });
  assert.deepEqual(calls[1].parameters.slice(-2), [null, 0]);
});
