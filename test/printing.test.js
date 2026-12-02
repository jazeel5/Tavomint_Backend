import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPrintConfig,
  printConfigSchema,
  validLogo,
} from '../src/modules/printing/print-config.js';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8ZkAAAAASUVORK5CYII=';
test('print configuration validates independent thermal profiles and bounded PNG uploads', () => {
  assert.equal(defaultPrintConfig.autoPrintKot, false);
  assert.equal(defaultPrintConfig.kot.fontSize, 18);
  assert.equal(defaultPrintConfig.receipt.fontSize, 16);
  assert.ok(validLogo(png));
  assert.ok(
    printConfigSchema.safeParse({ ...defaultPrintConfig, logoDataUrl: png })
      .success
  );
  for (const logoDataUrl of [
    'https://example.com/logo.png',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,aGVsbG8=',
    png + 'more',
    'data:image/png;base64,' + 'A'.repeat(140000),
  ])
    assert.equal(validLogo(logoDataUrl), false);
  const bytes = Buffer.from(png.split(',')[1], 'base64');
  bytes.writeUInt32BE(1025, 16);
  assert.equal(
    validLogo('data:image/png;base64,' + bytes.toString('base64')),
    false
  );
  for (const config of [
    { ...defaultPrintConfig, logoDataUrl: '' },
    { ...defaultPrintConfig, autoPrintKot: 'true' },
    {
      ...defaultPrintConfig,
      kot: { ...defaultPrintConfig.kot, paperWidth: 210 },
    },
    {
      ...defaultPrintConfig,
      receipt: { ...defaultPrintConfig.receipt, fontSize: 8 },
    },
    {
      ...defaultPrintConfig,
      kot: { ...defaultPrintConfig.kot, footer: 'x'.repeat(301) },
    },
    { ...defaultPrintConfig, printerHost: 'https://untrusted.example' },
  ])
    assert.equal(printConfigSchema.safeParse(config).success, false);
});
