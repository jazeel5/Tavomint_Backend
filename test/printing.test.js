import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPrintConfig,
  parseStoredPrintConfig,
  printConfigSchema,
  validLogo,
} from '../src/modules/printing/print-config.js';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8ZkAAAAASUVORK5CYII=';
test('print configuration validates independent thermal profiles and bounded PNG uploads', () => {
  assert.equal(defaultPrintConfig.autoPrintKot, false);
  assert.equal(defaultPrintConfig.kot.fontSize, 14);
  assert.equal(defaultPrintConfig.receipt.fontSize, 14);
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

test('both thermal profiles accept 12, 14 and 16 px and reject unsupported write sizes', () => {
  for (const kind of ['kot', 'receipt']) {
    for (const fontSize of [12, 14, 16]) {
      const config = {
        ...defaultPrintConfig,
        [kind]: { ...defaultPrintConfig[kind], fontSize },
      };
      assert.equal(printConfigSchema.parse(config)[kind].fontSize, fontSize);
    }
    for (const fontSize of [0, 11, 13, 15, 18, '14', null]) {
      const config = {
        ...defaultPrintConfig,
        [kind]: { ...defaultPrintConfig[kind], fontSize },
      };
      assert.equal(printConfigSchema.safeParse(config).success, false);
    }
  }
});

test('legacy stored 18 px settings stay readable without mutating saved configuration', () => {
  const stored = {
    ...defaultPrintConfig,
    kot: { ...defaultPrintConfig.kot, fontSize: 18, footer: 'Kitchen copy' },
    receipt: { ...defaultPrintConfig.receipt, fontSize: 18 },
  };
  const original = structuredClone(stored);
  const parsed = parseStoredPrintConfig(stored);
  assert.equal(parsed.kot.fontSize, 16);
  assert.equal(parsed.receipt.fontSize, 16);
  assert.equal(parsed.kot.footer, 'Kitchen copy');
  assert.deepEqual(stored, original);
  assert.deepEqual(
    parseStoredPrintConfig(defaultPrintConfig),
    defaultPrintConfig
  );
  assert.throws(() =>
    parseStoredPrintConfig({
      ...stored,
      kot: { ...stored.kot, fontSize: 20 },
    })
  );
});

test('untouched seeded profiles use Standard 14 px while saved selections are retained', () => {
  const seeded = {
    ...defaultPrintConfig,
    kot: { ...defaultPrintConfig.kot, fontSize: 18 },
    receipt: { ...defaultPrintConfig.receipt, fontSize: 16 },
  };
  assert.deepEqual(
    parseStoredPrintConfig(seeded, { neverConfigured: true }),
    defaultPrintConfig
  );
  const saved = parseStoredPrintConfig(seeded, { neverConfigured: false });
  assert.equal(saved.kot.fontSize, 16);
  assert.equal(saved.receipt.fontSize, 16);
  const selected = {
    ...seeded,
    kot: { ...seeded.kot, fontSize: 12 },
  };
  assert.deepEqual(
    parseStoredPrintConfig(selected, { neverConfigured: true }),
    selected
  );
  assert.equal(seeded.kot.fontSize, 18);
});
