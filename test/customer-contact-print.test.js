import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';
import { renderEBill } from '../src/modules/orders/e-bill.js';

const settings = { restaurantName: 'Contact printing test' };
const document = (kind) => ({
  ...samplePrintDocument(kind),
  customerPhone: '9000000201',
  customerAlternatePhone: '+91 (900) 000-0202',
  customerEmail: 'contact@example.test',
});
const render = (kind, profile = {}, source = document(kind)) =>
  renderPrintDocument({
    kind,
    document: source,
    settings,
    config: { [kind]: { showCustomer: true, ...profile } },
  });

test('KOT and receipt include both saved phone numbers under the customer-phone switch', () => {
  for (const kind of ['kot', 'receipt']) {
    const html = render(kind);
    assert.match(html, /9000000201/);
    assert.match(html, /Second phone: \+91 \(900\) 000-0202/);
    for (const hidden of [
      { showCustomer: false },
      { showCustomerPhone: false },
    ]) {
      assert.doesNotMatch(render(kind, hidden), /9000000201|900\) 000-0202/);
    }
    assert.match(render(kind, { showCustomerPhone: false }), /Sample guest/);
    assert.match(render(kind, { showCustomerEmail: false }), /Second phone:/);
  }
});

test('a secondary phone renders without a primary phone or customer name and remains escaped', () => {
  for (const kind of ['kot', 'receipt']) {
    const source = {
      ...document(kind),
      customerPhone: '',
      customerName: '',
      customerEmail: '',
      customerAddress: '',
    };
    const html = render(kind, {}, source);
    assert.match(html, /class="customer-details"/);
    assert.match(html, /Second phone:/);
    assert.doesNotMatch(
      render(kind, { showCustomerPhone: false }, source),
      /class="customer-details"/
    );
    const unsafe = render(
      kind,
      {},
      { ...source, customerAlternatePhone: '<script>unsafe</script>' }
    );
    assert.doesNotMatch(unsafe, /<script>/);
    assert.match(unsafe, /Second phone: &lt;script&gt;unsafe&lt;\/script&gt;/);
  }
});

test('thermal and fallback electronic bills preserve secondary phone snapshots', () => {
  const source = document('receipt');
  for (const config of [undefined, { receipt: { showCustomer: true } }]) {
    const bill = renderEBill(source, settings, config);
    assert.match(bill, /9000000201/);
    assert.match(bill, /Second phone: \+91 \(900\) 000-0202/);
    assert.match(bill, /contact@example\.test/);
  }
  assert.doesNotMatch(
    renderEBill(source, settings, {
      receipt: { showCustomer: true, showCustomerPhone: false },
    }),
    /9000000201|900\) 000-0202/
  );
  const legacy = samplePrintDocument('receipt');
  assert.doesNotMatch(renderEBill(legacy, settings), /Second phone:|undefined/);
});
