import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createKitchenSchema,
  updateKitchenSchema,
  claimPrinterKeysSchema,
} from '../src/modules/kitchen/kitchens.js';
import { schemas } from '../src/shared/validation.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';

test('kitchen identities validate immutable, bounded printer routing keys', () => {
  assert.deepEqual(
    createKitchenSchema.parse({ name: ' Juice kitchen ', printerKey: 'juice' }),
    { name: 'Juice kitchen', printerKey: 'juice' }
  );
  for (const printerKey of [
    'receipt',
    'Juice',
    'juice kitchen',
    '192.168.1.15',
    'http://printer',
    '_juice',
    'a'.repeat(41),
  ]) {
    assert.equal(
      createKitchenSchema.safeParse({ name: 'Kitchen', printerKey }).success,
      false
    );
  }
  assert.equal(
    createKitchenSchema.safeParse({ name: ' ', printerKey: 'juice' }).success,
    false
  );
  assert.equal(
    createKitchenSchema.safeParse({
      name: 'a'.repeat(121),
      printerKey: 'juice',
    }).success,
    false
  );
  assert.equal(
    updateKitchenSchema.safeParse({
      name: 'Juice',
      active: true,
      printerKey: 'another',
    }).success,
    false
  );
  assert.equal(
    updateKitchenSchema.safeParse({ name: 'Juice', active: true }).success,
    true
  );
});

test('agent capabilities remain backwards compatible without accepting wildcard destinations', () => {
  assert.deepEqual(claimPrinterKeysSchema.parse(undefined), ['kot', 'receipt']);
  assert.deepEqual(claimPrinterKeysSchema.parse(['juice', 'food', 'receipt']), [
    'juice',
    'food',
    'receipt',
  ]);
  for (const keys of [
    [],
    ['*'],
    ['juice', 'juice'],
    ['Main'],
    Array.from({ length: 51 }, (_, i) => `k${i}`),
  ]) {
    assert.equal(claimPrinterKeysSchema.safeParse(keys).success, false);
  }
});

test('menu assignment accepts a kitchen UUID but rejects a printer address or empty kitchen', () => {
  const menu = {
    categoryId: 'c20e5967-6553-4c93-8f94-54f8ba9439a6',
    name: 'Orange juice',
    priceCents: 10000,
    isVeg: true,
    available: true,
    emoji: '🥤',
  };
  assert.equal(schemas.menu.safeParse(menu).success, true);
  assert.equal(
    schemas.menu.safeParse({
      ...menu,
      kitchenId: 'c20e5967-6553-4c93-8f94-54f8ba9439a6',
    }).success,
    true
  );
  for (const kitchenId of ['', null, '192.168.1.15', 'juice'])
    assert.equal(schemas.menu.safeParse({ ...menu, kitchenId }).success, false);
});

test('KOT header shows its frozen kitchen name as escaped text without changing receipt header', () => {
  const name = 'Juice <kitchen> & drinks';
  const doc = { ...samplePrintDocument('kot'), kitchenName: name };
  const kot = renderPrintDocument({ kind: 'kot', document: doc });
  assert.match(
    kot,
    /<span class="kitchen-name">Juice &lt;kitchen&gt; &amp; drinks<\/span>/
  );
  assert.doesNotMatch(
    renderPrintDocument({ kind: 'receipt', document: doc }),
    /class="kitchen-name"/
  );
});
