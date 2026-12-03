import test from 'node:test';
import assert from 'node:assert/strict';
import { renderEBill } from '../src/modules/orders/e-bill.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';

const settings = {
  restaurantName: 'The Good Plate',
  address: 'Main Road',
  phone: '1234567890',
  gstNumber: 'TESTGST',
};
const render = (kind, extra = {}) =>
  renderPrintDocument({
    kind,
    settings,
    document: samplePrintDocument(kind),
    ...extra,
  });

test('thermal documents use readable black type and the Epson printable area', () => {
  const kot = render('kot');
  assert.match(kot, /id="print-document"/);
  assert.match(kot, /width:72mm/);
  assert.match(kot, /body\{[^}]*font-size:14px/);
  assert.match(kot, /class="qty">2×/);
  assert.match(kot, /text-align:center/);
  assert.match(kot, /color:#000/);
  assert.doesNotMatch(kot, /Bill #45/); // Avoid redundant per-line order numbers.
  assert.match(kot, /Order #45/);
  const small = render('receipt', {
    config: { receipt: { paperWidth: 58, fontSize: 14 } },
  });
  assert.match(small, /width:52.5mm/);
  assert.match(small, /data-paper-width="58"/);
  assert.match(small, /grid-template-columns:minmax\(0,1fr\) auto/);
});

test('restaurant, items, notes and footer cannot inject markup or resource loads', () => {
  const attack =
    '</style><script>alert(1)</script><img src="https://evil.test/">';
  const doc = samplePrintDocument('kot');
  doc.items[0].name = attack;
  doc.notes = attack;
  const html = render('kot', {
    document: doc,
    settings: { restaurantName: attack },
    config: {
      logoDataUrl: 'https://evil.test/logo',
      kot: { footer: attack, fontSize: attack },
    },
  });
  assert.doesNotMatch(html, /<script|<img/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /body\{[^}]*font-size:14px/);
});

test('font choices scale receipt text and KOT item emphasis with a 14 px default', () => {
  for (const kind of ['kot', 'receipt']) {
    assert.match(render(kind), /body\{[^}]*font-size:14px/);
    for (const fontSize of [12, 14, 16]) {
      const html = render(kind, { config: { [kind]: { fontSize } } });
      assert.match(html, new RegExp(`body\\{[^}]*font-size:${fontSize}px`));
      const itemSize = kind === 'kot' ? fontSize + 6 : fontSize;
      assert.match(html, new RegExp(`\\.item-name\\{font-size:${itemSize}px`));
    }
    const legacy = render(kind, { config: { [kind]: { fontSize: 18 } } });
    assert.match(legacy, /body\{[^}]*font-size:16px/);
  }
});

test('KOT and bill customizations are independent and logo is optional', () => {
  const logo = 'data:image/png;base64,iVBORw0KGgo=';
  const config = {
    logoDataUrl: logo,
    kot: {
      showLogo: false,
      showStaff: false,
      showNotes: false,
      footer: 'Kitchen copy',
    },
    receipt: {
      showLogo: true,
      showAddress: false,
      showPhone: false,
      showCustomer: false,
      footer: 'Come again',
    },
  };
  const kot = render('kot', { config });
  assert.doesNotMatch(
    kot,
    /<img|Sent by:|Service team|Less spicy|Serve starters first/
  );
  assert.match(kot, /Kitchen copy/);
  const bill = render('receipt', { config });
  assert.match(bill, /<img class="restaurant-logo"/);
  assert.doesNotMatch(bill, /Main Road|1234567890|Sample guest/);
  assert.match(bill, /GSTIN: TESTGST/);
  assert.match(bill, /Come again/);
  assert.doesNotMatch(render('receipt'), /<img/);
});

test('issued bills retain their restaurant identity, money and customer balance', () => {
  const doc = samplePrintDocument('receipt');
  doc.invoiceIssuer = {
    restaurantName: 'Original issuer',
    address: 'Original address',
  };
  doc.accountBill = {
    collectedCents: 10400,
    outstandingCents: 40000,
    dueOn: '2026-02-01',
  };
  doc.paymentStatus = 'unpaid';
  const html = render('receipt', { document: doc });
  assert.match(html, /Original issuer/);
  assert.doesNotMatch(html, /The Good Plate/);
  assert.match(html, /₹504\.00/);
  assert.match(html, /Balance due/);
  assert.match(html, /₹400\.00/);
  assert.match(html, /UNPAID/);
});

test('samples, reprints, cancelled items and cancelled bills have explicit labels', () => {
  const sample = renderPrintDocument({ kind: 'kot', settings });
  assert.match(sample, /SAMPLE · NOT AN ORDER/);
  assert.doesNotMatch(render('kot'), /SAMPLE · NOT AN ORDER/);
  assert.match(render('receipt', { reprint: true }), /REPRINT/);
  const kot = samplePrintDocument('kot');
  kot.items[0].billStatus = 'cancelled';
  assert.match(render('kot', { document: kot }), /CANCELLED: Chicken biryani/);
  const bill = samplePrintDocument('receipt');
  bill.status = 'cancelled';
  assert.match(render('receipt', { document: bill }), /class="flag">CANCELLED/);
});

test('downloaded e-bills use the same customized thermal document', () => {
  const doc = samplePrintDocument('receipt');
  const config = {
    receipt: { paperWidth: 80, fontSize: 18, footer: 'Visit again soon' },
  };
  assert.equal(
    renderEBill(doc, settings, config),
    render('receipt', { document: doc, config })
  );
});

test('removed KOT lines remain crossed out and cancellation instructions cannot be hidden', () => {
  const doc = samplePrintDocument('kot');
  doc.items[0].voidedAt = '2026-01-01T13:01:00Z';
  doc.items[0].voidReason = 'Guest changed <meal>';
  const html = render('kot', {
    document: doc,
    config: { kot: { showNotes: false } },
  });
  assert.match(html, /UPDATED KOT/);
  assert.match(html, /REMOVED — DO NOT PREPARE/);
  assert.match(html, /class="kot-item cancelled"/);
  assert.match(html, /text-decoration:line-through/);
  assert.match(html, /Reason: Guest changed &lt;meal&gt;/);
  assert.match(html, /Pepsi/);
  const notice = render('kot', {
    document: {
      ...doc,
      items: [doc.items[0]],
      removalNotice: true,
      changedByName: 'Manager',
      changedAt: doc.items[0].voidedAt,
    },
  });
  assert.match(notice, /REMOVAL NOTICE — DO NOT PREPARE/);
  assert.match(notice, /Changed by: Manager/);
  assert.doesNotMatch(notice, /Pepsi/);
});
