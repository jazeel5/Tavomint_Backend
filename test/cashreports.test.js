import test from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ||=
  'postgresql://test:test@127.0.0.1:1/poss_unit_only';
const { cashSchemas, reportDates, csvCell } =
  await import('../src/modules/cash/cash.routes.js');
test('cash entries require positive integer paise, an explanation and retry key', () => {
  const base = {
    kind: 'manual_out',
    amountCents: 1,
    reason: 'Supplies',
    idempotencyKey: '351d0f74-364d-4151-9edc-c970bf0c3c65',
  };
  assert.equal(cashSchemas.entry.safeParse(base).success, true);
  for (const amountCents of [0, -1, 0.5, 2147483648])
    assert.equal(
      cashSchemas.entry.safeParse({ ...base, amountCents }).success,
      false
    );
  assert.equal(
    cashSchemas.entry.safeParse({ ...base, kind: 'sale' }).success,
    false
  );
  assert.equal(
    cashSchemas.entry.safeParse({ ...base, reason: 'x' }).success,
    false
  );
});
test('report ranges reject impossible dates, reversed ranges and excessive spans', () => {
  assert.deepEqual(reportDates({ from: '2026-01-01', to: '2026-01-31' }), {
    from: '2026-01-01',
    to: '2026-01-31',
  });
  for (const query of [
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-03-02', to: '2026-03-01' },
    { from: '2020-01-01', to: '2026-01-01' },
    { from: ['2026-01-01'], to: '2026-01-02' },
  ])
    assert.throws(() => reportDates(query));
});
test('CSV quotes arbitrary text, prevents formula injection and preserves numeric negatives', () => {
  assert.equal(csvCell('Name, "quoted"'), '"Name, ""quoted"""');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('  +SUM(1,2)'), '"\'  +SUM(1,2)"');
  assert.equal(csvCell(-123), '"-123"');
  assert.equal(csvCell(null), '""');
});
