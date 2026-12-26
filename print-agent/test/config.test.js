import test from 'node:test';
import assert from 'node:assert/strict';
import { privateIPv4, readConfig, validateJob } from '../src/config.js';
const valid = {
  PRINT_AGENT_API_URL: 'https://api.example.com/api/print-agent',
  PRINT_AGENT_TOKEN: 'x'.repeat(48),
  KOT_PRINTER_HOST: '192.168.1.50',
  BILL_PRINTER_HOST: '192.168.1.51',
};
test('separate private LAN addresses required; defaults to port 9100', () => {
  const config = readConfig(valid);
  assert.equal(config.printers.kot.host, '192.168.1.50');
  assert.equal(config.printers.receipt.port, 9100);
  for (const host of [
    '8.8.8.8',
    '169.254.169.254',
    '127.0.0.1',
    'printer.example.com',
    'TM-T82X',
    '172.32.1.1',
    '10.1.2.256',
  ])
    assert.equal(privateIPv4(host), false);
  for (const host of [
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
  ])
    assert.equal(privateIPv4(host), true);
  assert.throws(
    () => readConfig({ ...valid, BILL_PRINTER_HOST: '' }),
    /BILL_PRINTER_HOST/
  );
  assert.throws(() => readConfig({ ...valid, KOT_PRINTER_PORT: '-1' }), /port/);
});
test('cloud URL rejects credential leaks, non-HTTPS and query strings', () => {
  for (const url of [
    'http://api.example.com/api/print-agent',
    'https://user:pass@api.example.com/api/print-agent',
    'https://api.example.com/api/print-agent?secret=x',
    'https://api.example.com',
  ])
    assert.throws(() => readConfig({ ...valid, PRINT_AGENT_API_URL: url }));
  assert.doesNotThrow(() =>
    readConfig({
      ...valid,
      PRINT_AGENT_API_URL: 'http://127.0.0.1:4000/api/print-agent',
      ALLOW_INSECURE_LOCAL_API: 'true',
    })
  );
});
test('kitchen printers extend the legacy pair with validated local destinations', () => {
  const config = readConfig({
    ...valid,
    KITCHEN_PRINTERS: JSON.stringify({
      juice: { host: '192.168.1.60' },
      food: { host: ' 192.168.1.61 ', port: 9101 },
      fast_food: { host: '10.0.0.21', port: 9100 },
    }),
  });
  assert.deepEqual(config.printers, {
    kot: { host: '192.168.1.50', port: 9100 },
    receipt: { host: '192.168.1.51', port: 9100 },
    juice: { host: '192.168.1.60', port: 9100 },
    food: { host: '192.168.1.61', port: 9101 },
    fast_food: { host: '10.0.0.21', port: 9100 },
  });
  for (const KITCHEN_PRINTERS of ['', ' ', '{}'])
    assert.deepEqual(
      readConfig({ ...valid, KITCHEN_PRINTERS }).printers,
      readConfig(valid).printers
    );
});
test('kitchen configuration rejects invalid maps, overrides and unsafe addresses', () => {
  const json = JSON.stringify;
  for (const KITCHEN_PRINTERS of [
    'not json',
    'null',
    '[]',
    'true',
    json({ kot: { host: '192.168.1.60' } }),
    json({ receipt: { host: '192.168.1.60' } }),
    json({ 'Kitchen 1': { host: '192.168.1.60' } }),
    json({ ['a'.repeat(41)]: { host: '192.168.1.60' } }),
    '{"__proto__":{"host":"192.168.1.60"}}',
    json({ juice: null }),
    json({ juice: [] }),
    json({ juice: { host: '8.8.8.8' } }),
    json({ juice: { host: '127.0.0.1' } }),
    json({ juice: { host: 'printer.example.com' } }),
    json({ juice: { host: '192.168.1.60', token: 'hidden' } }),
    ...[0, -1, 65536, 3.5, '9100', null, true].map((port) =>
      json({ juice: { host: '192.168.1.60', port } })
    ),
    json(
      Object.fromEntries(
        Array.from({ length: 21 }, (_, i) => [
          `kitchen${i}`,
          { host: '192.168.1.60' },
        ])
      )
    ),
  ])
    assert.throws(() => readConfig({ ...valid, KITCHEN_PRINTERS }));
  assert.doesNotThrow(() =>
    readConfig({
      ...valid,
      KITCHEN_PRINTERS: json(
        Object.fromEntries(
          Array.from({ length: 20 }, (_, i) => [
            `kitchen${i}`,
            { host: '192.168.1.60' },
          ])
        )
      ),
    })
  );
});
test('untrusted cloud payloads are bounded and paths cannot escape journal', () => {
  const job = {
    id: 'abc-123',
    leaseToken: 'x'.repeat(40),
    kind: 'kot',
    html: '<article></article>',
    paperWidth: 80,
    leaseExpiresAt: new Date().toISOString(),
  };
  assert.equal(validateJob(job).id, 'abc-123');
  assert.equal(validateJob(job).printerKey, 'kot');
  assert.equal(validateJob({ ...job, kind: 'receipt' }).printerKey, 'receipt');
  assert.equal(
    validateJob({ ...job, printerKey: 'juice' }).printerKey,
    'juice'
  );
  for (const patch of [
    { id: undefined },
    { id: null },
    { id: ['abc-123'] },
    { id: '../escape' },
    { html: 'x'.repeat(2 * 1024 * 1024 + 1) },
    { kind: 'exec' },
    { paperWidth: 100 },
    { leaseExpiresAt: 'invalid' },
    { printerKey: null },
    { printerKey: '' },
    { printerKey: '192.168.1.60' },
    { printerKey: '__proto__' },
    { printerKey: 'Kitchen' },
  ])
    assert.throws(() => validateJob({ ...job, ...patch }));
});
