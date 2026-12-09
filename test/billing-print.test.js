import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';
import { renderEBill } from '../src/modules/orders/e-bill.js';

const receipt = {
  ...samplePrintDocument('receipt'),
  subtotalCents: 9990,
  discountType: 'percent',
  discountPercentBps: 1000,
  discountCents: 999,
  taxCents: 450,
  roundOffEnabled: true,
  roundOffCents: -41,
  totalCents: 9400,
};
const settings = { restaurantName: 'Test restaurant' };
const print = (document, profile = {}) =>
  renderPrintDocument({
    kind: 'receipt',
    document,
    settings,
    config: { receipt: profile },
  });

test('browser/agent receipt and e-bill show percentage, negative round off, and the saved payable total', () => {
  for (const html of [
    print(receipt),
    renderEBill(receipt, settings),
    renderEBill(receipt, settings, {}),
  ]) {
    assert.match(html, /Discount \(10%\)/);
    assert.match(html, /Round off/);
    assert.match(html, /−₹0\.41/);
    assert.match(html, /₹94\.00/);
    assert.match(html, /₹9\.99/);
  }
});
test('positive and zero round off have unambiguous signs, legacy bills retain their amounts', () => {
  for (const [roundOffCents, pattern] of [
    [49, /\+₹0\.49/],
    [0, />₹0\.00</],
  ]) {
    const doc = { ...receipt, roundOffCents };
    assert.match(print(doc), pattern);
    assert.match(renderEBill(doc, settings), pattern);
  }
  const legacy = {
    ...receipt,
    discountType: 'amount',
    roundOffEnabled: false,
    roundOffCents: 0,
    totalCents: 9441,
  };
  for (const html of [print(legacy), renderEBill(legacy, settings)]) {
    assert.doesNotMatch(html, /Round off|Discount \(10%\)/);
    assert.match(html, /₹94\.41/);
  }
});
test('round-off visibility is independent from other bill totals and never appears as a KOT total', () => {
  const hidden = print(receipt, { showRoundOff: false });
  assert.doesNotMatch(hidden, /Round off/);
  assert.match(hidden, /₹94\.00/);
  assert.match(
    print(receipt, { showTax: false, showDiscount: false }),
    /Round off/
  );
  assert.doesNotMatch(
    renderPrintDocument({ kind: 'kot', document: receipt, settings }),
    /Round off/
  );
});
