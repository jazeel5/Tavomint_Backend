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

test('KOT and receipt bold settings default to enabled and can be changed independently', () => {
  assert.equal(defaultPrintConfig.kot.boldText, true);
  assert.equal(defaultPrintConfig.receipt.boldText, true);
  for (const kotBold of [false, true]) {
    for (const receiptBold of [false, true]) {
      const config = {
        ...defaultPrintConfig,
        kot: { ...defaultPrintConfig.kot, boldText: kotBold },
        receipt: { ...defaultPrintConfig.receipt, boldText: receiptBold },
      };
      const parsed = printConfigSchema.parse(config);
      assert.equal(parsed.kot.boldText, kotBold);
      assert.equal(parsed.receipt.boldText, receiptBold);
      assert.deepEqual(parseStoredPrintConfig(config), parsed);
    }
  }
});

test('legacy profiles missing boldText retain bold printing without rewriting saved data', () => {
  const legacy = structuredClone(defaultPrintConfig);
  delete legacy.kot.boldText;
  delete legacy.receipt.boldText;
  const original = structuredClone(legacy);
  assert.deepEqual(printConfigSchema.parse(legacy), defaultPrintConfig);
  assert.deepEqual(parseStoredPrintConfig(legacy), defaultPrintConfig);
  assert.deepEqual(legacy, original);

  // A client may only have learned about one of the two profile switches.
  const partial = {
    ...legacy,
    kot: { ...legacy.kot, boldText: false },
  };
  const parsed = printConfigSchema.parse(partial);
  assert.equal(parsed.kot.boldText, false);
  assert.equal(parsed.receipt.boldText, true);
});

test('both bold switches require boolean values without coercion', () => {
  for (const kind of ['kot', 'receipt']) {
    for (const boldText of ['true', 'false', '', 0, 1, null, [], {}]) {
      const config = {
        ...defaultPrintConfig,
        [kind]: { ...defaultPrintConfig[kind], boldText },
      };
      assert.equal(printConfigSchema.safeParse(config).success, false);
      assert.throws(() => parseStoredPrintConfig(config));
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
