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
  assert.match(
    kot,
    /class="item-name">Chicken biryani<\/strong>[^]*?class="qty">2<\/strong>/
  );
  assert.match(
    kot,
    /<span>Item<\/span><span class="quantity-heading">Qty\.<\/span>/
  );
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

test('KOT customer name, phone and multiline address print above item-first quantity rows', () => {
  const document = {
    ...samplePrintDocument('kot'),
    customerName: 'Sample <Guest>',
    customerPhone: '90000 00000',
    customerAddress: 'Building A & B\nMarket Road, Mangaluru',
    items: [{ name: 'Mutton Mandi (Full)', quantity: 12 }],
  };
  const html = render('kot', {
    document,
    config: { kot: { showCustomer: true } },
  });
  assert.match(html, /Name: Sample &lt;Guest&gt;/);
  assert.match(html, /Phone: 90000 00000/);
  assert.match(html, /Address: Building A &amp; B\nMarket Road, Mangaluru/);
  assert.ok(
    html.indexOf('class="customer-details"') < html.indexOf('class="items"')
  );
  assert.match(
    html,
    /class="item-name">Mutton Mandi \(Full\)<\/strong><\/div><strong class="qty">12<\/strong>/
  );
  assert.doesNotMatch(html, /12×|undefined|null/);
  const hidden = render('kot', {
    document,
    config: { kot: { showCustomer: false } },
  });
  assert.doesNotMatch(
    hidden,
    /class="customer-details"|Sample &lt;Guest&gt;|90000 00000|Market Road/
  );
  const walkIn = render('kot', {
    document: {
      ...document,
      customerName: null,
      customerPhone: '',
      customerAddress: '',
    },
    config: { kot: { showCustomer: true } },
  });
  assert.doesNotMatch(
    walkIn,
    /class="customer-details"|<p>Name:|<p>Phone:|<p>Address:/
  );
  const addressOnly = render('kot', {
    document: {
      ...document,
      customerName: null,
      customerPhone: '',
      customerAddress: 'Delivery entrance',
    },
    config: { kot: { showCustomer: true } },
  });
  assert.match(addressOnly, /Address: Delivery entrance/);
  assert.doesNotMatch(addressOnly, /<p>Name:|<p>Phone:/);
});

test('compact metadata shares short fields while retaining full dates, contact details and service labels', () => {
  for (const kind of ['kot', 'receipt']) {
    const html = render(kind, {
      config: { [kind]: { showCustomer: true } },
    });
    assert.match(
      html,
      /class="details-row service-row">[^]*?Table 4[^]*?dine in<\/span><\/div>/
    );
    assert.match(
      html,
      /class="details-row date-row">[^]*?01 Jan 2026<\/span><span>06:30 pm IST<\/span><\/div>/
    );
    assert.match(
      html,
      /class="details-row customer-row">[^]*?Sample guest<\/span><span>(Phone: )?90000 00000<\/span><\/div>/
    );
    assert.match(html, /12 Market Road, Mangaluru/);
    assert.match(html, /\.details-row\{[^}]*flex-wrap:wrap/);
    assert.doesNotMatch(
      html,
      /text-overflow:ellipsis|line-clamp|overflow:hidden/
    );
  }
  const contactOnly = render('receipt', {
    document: {
      ...samplePrintDocument('receipt'),
      customerName: null,
      customerEmail: 'guest@example.test',
    },
  });
  assert.match(contactOnly, /90000 00000/);
  assert.match(contactOnly, /guest@example.test/);
  assert.match(contactOnly, /12 Market Road, Mangaluru/);
});

test('compact updated notice keeps explicit item actions and combines cancellation context without hiding it', () => {
  const document = {
    ...samplePrintDocument('kot'),
    changeNotice: true,
    changeItems: [
      {
        name: 'Old dish',
        quantity: 2,
        changeAction: 'remove',
        originalKotNumber: 122,
        voidReason: 'Wrong dish',
        billNumber: 46,
      },
      { name: 'New dish', quantity: 2, changeAction: 'add' },
    ],
  };
  for (const fontSize of [12, 14, 16]) {
    const html = render('kot', {
      document,
      config: { kot: { fontSize, showNotes: false, showRemovedLabel: true } },
    });
    assert.match(html, /class="change-flag">UPDATED KOT<\/p>/);
    assert.doesNotMatch(html, /Removed items are crossed out/);
    assert.match(html, /REMOVED — DO NOT PREPARE/);
    assert.match(html, /NEW — PREPARE/);
    assert.match(
      html,
      /class="details-row item-context"><span class="removal-reason">Reason: Wrong dish<\/span><span class="allocation">Previous KOT #122<\/span><span class="allocation">Bill #46<\/span>/
    );
    assert.match(
      html,
      new RegExp(`\\.removal-reason\\{[^}]*font-size:${fontSize}px`)
    );
  }
});

test('font choices keep compact KOT and receipt item names at the selected body size', () => {
  for (const kind of ['kot', 'receipt']) {
    assert.match(render(kind), /body\{[^}]*font-size:14px/);
    for (const fontSize of [12, 14, 16]) {
      const html = render(kind, { config: { [kind]: { fontSize } } });
      assert.match(html, new RegExp(`body\\{[^}]*font-size:${fontSize}px`));
      const itemSize = fontSize;
      assert.match(html, new RegExp(`\\.item-name\\{font-size:${itemSize}px`));
    }
    const legacy = render(kind, { config: { [kind]: { fontSize: 18 } } });
    assert.match(legacy, /body\{[^}]*font-size:16px/);
  }
});

test('body and item bold can both be disabled independently for each profile', () => {
  for (const kind of ['kot', 'receipt']) {
    const other = kind === 'kot' ? 'receipt' : 'kot';
    const config = {
      [kind]: { boldText: false, itemBoldText: false },
      [other]: { boldText: true },
    };
    const normal = render(kind, { config });
    const weights = [...normal.matchAll(/font-weight:(\d+)/g)].map((m) => m[1]);
    assert.ok(weights.length > 10);
    assert.ok(weights.every((weight) => weight === '400'));
    assert.match(normal, /strong\{font-weight:400\}/);
    assert.match(render(other, { config }), /strong\{font-weight:800\}/);
    assert.match(render(kind), /strong\{font-weight:800\}/);
    assert.match(normal, /body\{[^}]*font-size:14px/);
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
  assert.match(
    render('kot', {
      document: kot,
      config: { kot: { showRemovedLabel: true } },
    }),
    /class="removal-label">CANCELLED/
  );
  assert.match(render('kot', { document: kot }), /class="kot-item cancelled"/);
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

test('removed KOT lines remain crossed out and cancellation context is independent of preparation notes', () => {
  const doc = samplePrintDocument('kot');
  doc.items[0].voidedAt = '2026-01-01T13:01:00Z';
  doc.items[0].voidReason = 'Guest changed <meal>';
  const html = render('kot', {
    document: doc,
    config: { kot: { showNotes: false, showRemovedLabel: true } },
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

test('replacement KOT shows removed and new dishes together without cancelling the new dish', () => {
  const document = {
    ...samplePrintDocument('kot'),
    changeNotice: true,
    changedAt: '2026-01-01T13:05:00Z',
    changedByName: 'Manager',
    items: [
      {
        name: 'Chicken fry',
        quantity: 1,
        changeAction: 'remove',
        originalKotNumber: 122,
        voidReason: 'Replace with chicken tikka fry',
      },
      {
        name: 'Chicken tikka fry',
        quantity: 1,
        changeAction: 'add',
        notes: 'Less spicy',
      },
      { name: 'Pepsi', quantity: 1, changeAction: 'prepare' },
    ],
  };
  for (const boldText of [true, false]) {
    const html = render('kot', {
      document: {
        ...document,
        items: [document.items[1]],
        changeItems: document.items,
      },
      config: { kot: { boldText, showRemovedLabel: true } },
    });
    assert.match(html, /UPDATED KOT/);
    assert.match(html, /Changed by: Manager/);
    assert.match(html, /Previous KOT #122/);
    assert.match(
      html,
      /class="kot-item cancelled"[^]*REMOVED — DO NOT PREPARE[^]*Chicken fry/
    );
    assert.match(
      html,
      /class="kot-item">[^]*?NEW — PREPARE[^]*?class="item-name">Chicken tikka fry<\/strong>[^]*?class="qty">1<\/strong>/
    );
    assert.match(html, /class="addition-label">PREPARE<\/p>/);
    assert.match(html, /Note: Less spicy/);
    assert.equal((html.match(/class="kot-item cancelled"/g) || []).length, 1);
    assert.doesNotMatch(html, /REMOVAL NOTICE — DO NOT PREPARE/);
    assert.match(html, /text-decoration:line-through/);
  }
  const hiddenStaff = render('kot', {
    document,
    config: { kot: { showStaff: false, showRemovedLabel: true } },
  });
  assert.doesNotMatch(hiddenStaff, /Changed by:|Sent by:/);
  assert.match(hiddenStaff, /REMOVED — DO NOT PREPARE/);
  const oldKitchen = render('kot', {
    document: { ...document, items: [], changeItems: [document.items[0]] },
  });
  assert.match(oldKitchen, /REMOVAL NOTICE — DO NOT PREPARE/);
  assert.doesNotMatch(oldKitchen, /class="addition-label"/);
  assert.doesNotMatch(oldKitchen, /class="item-name">Chicken tikka fry/);
  const remainingOriginal = render('kot', {
    document: {
      ...document,
      status: 'cancelled',
      items: [],
      changeItems: [document.items[0], document.items[2]],
    },
  });
  assert.match(remainingOriginal, /class="addition-label">PREPARE/);
  assert.doesNotMatch(remainingOriginal, /class="flag">CANCELLED/);
  assert.doesNotMatch(remainingOriginal, /REMOVAL NOTICE — DO NOT PREPARE/);
});
