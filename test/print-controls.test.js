import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPrintConfig,
  mergePrintConfigUpdate,
  parseStoredPrintConfig,
  printConfigSchema,
  printVisibilityDefaults,
} from '../src/modules/printing/print-config.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';
import {
  kotPaymentBillId,
  receiptPaymentQr,
} from '../src/modules/printing/upi-qr.js';

const recipient = {
  enabled: true,
  upiId: 'controls-test@bank',
  payeeName: 'Controls test payee',
};
const bill = {
  ...samplePrintDocument('receipt'),
  id: 'bill-current',
  number: 987,
  customerAlternatePhone: '9123456789',
  customerPhone: '9876543210',
  discountCents: 1200,
  couponCode: 'ONLY-COUPON',
  payments: [{ method: 'bank', amountCents: 10400 }],
  accountBill: {
    status: 'open',
    collectedCents: 10400,
    outstandingCents: 40000,
    dueOn: '2026-12-31',
  },
};
const ticket = {
  ...samplePrintDocument('kot'),
  id: 'ticket-historical',
  number: 123,
  orderNumber: 45,
  orderId: 'bill-historical',
  items: [
    { name: 'Current meal', quantity: 2, billId: bill.id, billStatus: 'open' },
  ],
  paymentOrder: bill,
};
const html = (kind, document, profile = {}, extra = {}) =>
  renderPrintDocument({
    kind,
    document,
    settings: { restaurantName: 'Control restaurant', gstNumber: 'ONLY-GST' },
    config: {
      paymentQr: recipient,
      [kind]: { showCustomer: true, ...profile },
    },
    ...extra,
  });
const content = (value) => value.match(/<main\b[^>]*>([^]*)<\/main>/)[1];

test('edited KOT reasons have their own escaped, persistent visibility control', () => {
  const document = {
    ...ticket,
    changeNotice: true,
    changeReason: 'Guest changed <meal> & quantity',
    changeItems: [
      {
        name: 'Old meal',
        quantity: 1,
        changeAction: 'remove',
        voidReason: 'Item removed',
      },
      { name: 'New meal', quantity: 2, changeAction: 'add' },
    ],
  };
  const visible = content(
    html('kot', document, {
      showNotes: false,
      showCancellationReason: false,
      showChangeNotice: false,
    })
  );
  assert.match(
    visible,
    /Edit reason: Guest changed &lt;meal&gt; &amp; quantity/
  );
  assert.equal((visible.match(/Edit reason:/g) || []).length, 1);
  assert.doesNotMatch(visible, /Item removed|UPDATED KOT/);
  const hidden = content(html('kot', document, { showChangeReason: false }));
  assert.doesNotMatch(hidden, /Edit reason:|Guest changed/);
  assert.match(hidden, /Item removed/);
  assert.doesNotMatch(
    content(html('receipt', { ...bill, ...document })),
    /Edit reason:/
  );
  assert.doesNotMatch(
    content(html('kot', { ...document, changeReason: '' })),
    /change-reason/
  );
  const removal = {
    ...document,
    changeNotice: false,
    removalNotice: true,
    removalReason: 'Only remove this item',
  };
  const removalHtml = content(
    html('kot', removal, { showCancellationReason: false })
  );
  assert.match(removalHtml, /Edit reason: Only remove this item/);
  assert.doesNotMatch(removalHtml, /Guest changed/);
  assert.doesNotMatch(
    content(html('kot', removal, { showChangeReason: false })),
    /Edit reason:/
  );
  const config = structuredClone(defaultPrintConfig);
  config.kot.showChangeReason = false;
  assert.equal(
    parseStoredPrintConfig(printConfigSchema.parse(config)).kot
      .showChangeReason,
    false
  );
  const legacy = structuredClone(config);
  delete legacy.kot.showChangeReason;
  assert.equal(
    mergePrintConfigUpdate(legacy, config).kot.showChangeReason,
    false
  );
});

test('all print controls use strict booleans and actual additive defaults', () => {
  for (const kind of ['kot', 'receipt']) {
    for (const [key, fallback] of Object.entries(printVisibilityDefaults)) {
      assert.equal(defaultPrintConfig[kind][key], fallback, `${kind}.${key}`);
      for (const value of [true, false]) {
        const config = structuredClone(defaultPrintConfig);
        config[kind][key] = value;
        assert.equal(printConfigSchema.parse(config)[kind][key], value);
      }
      for (const value of [null, 'false', 0, 1, {}, []]) {
        const config = structuredClone(defaultPrintConfig);
        config[kind][key] = value;
        assert.equal(
          printConfigSchema.safeParse(config).success,
          false,
          `${key}: ${JSON.stringify(value)}`
        );
      }
    }
    assert.equal(defaultPrintConfig[kind].showRemovedLabel, false);
    assert.equal(defaultPrintConfig[kind].showPaymentQr, kind === 'receipt');
    assert.equal(defaultPrintConfig[kind].qrSizeMm, 30);
    for (const key of ['showPaymentQr', 'itemBoldText']) {
      for (const value of [null, 'true', 0, [], {}]) {
        const config = structuredClone(defaultPrintConfig);
        config[kind][key] = value;
        assert.equal(printConfigSchema.safeParse(config).success, false);
      }
    }
    for (const size of [25, 27, 30, 50]) {
      const config = structuredClone(defaultPrintConfig);
      config[kind].qrSizeMm = size;
      assert.equal(printConfigSchema.parse(config)[kind].qrSizeMm, size);
    }
    for (const size of [0, 24, 51, 30.5, '30', null]) {
      const config = structuredClone(defaultPrintConfig);
      config[kind].qrSizeMm = size;
      assert.equal(printConfigSchema.safeParse(config).success, false);
    }
  }
});

test('legacy saves preserve false controls, independent QR size and toggle, and item weight', () => {
  const stored = structuredClone(defaultPrintConfig),
    incoming = structuredClone(defaultPrintConfig);
  for (const kind of ['kot', 'receipt']) {
    for (const key of [
      ...Object.keys(printVisibilityDefaults),
      'showPaymentQr',
      'itemBoldText',
      'qrSizeMm',
    ])
      delete incoming[kind][key];
    for (const key of Object.keys(printVisibilityDefaults))
      stored[kind][key] = !printVisibilityDefaults[key];
    stored[kind].showPaymentQr = kind === 'kot';
    stored[kind].itemBoldText = false;
    stored[kind].qrSizeMm = kind === 'kot' ? 27 : 50;
  }
  const original = structuredClone(stored);
  const merged = mergePrintConfigUpdate(incoming, stored);
  assert.deepEqual(merged, stored);
  assert.deepEqual(stored, original);
  const missing = structuredClone(incoming);
  missing.receipt.boldText = false;
  const normalized = parseStoredPrintConfig(missing);
  assert.equal(normalized.kot.itemBoldText, true);
  assert.equal(normalized.receipt.itemBoldText, false);
  assert.equal(normalized.kot.showRemovedLabel, false);
  assert.equal(normalized.receipt.showRemovedLabel, false);
  assert.equal(
    mergePrintConfigUpdate(missing, missing).kot.showRemovedLabel,
    false
  );
  incoming.kot.showRemovedLabel = false;
  incoming.receipt.showPaymentQr = true;
  const explicit = mergePrintConfigUpdate(incoming, stored);
  assert.equal(explicit.kot.showRemovedLabel, false);
  assert.equal(explicit.receipt.showPaymentQr, true);
});

test('KOT items stay compact and independently bold while quantity follows body emphasis', () => {
  for (const fontSize of [12, 14, 16]) {
    const result = html('kot', ticket, { fontSize, boldText: false });
    assert.match(
      result,
      new RegExp(`\\.item-name\\{font-size:${fontSize}px;font-weight:800;`)
    );
    assert.match(
      result,
      new RegExp(`\\.qty\\{font-size:${fontSize}px;font-weight:400;`)
    );
    assert.match(
      html('kot', ticket, { fontSize, itemBoldText: false }),
      /\.item-name\{[^}]*font-weight:400/
    );
  }
  assert.match(
    html('receipt', bill, { boldText: false }),
    /\.item-name\{[^}]*font-weight:400/
  );
  assert.match(
    html('receipt', bill, { boldText: false, itemBoldText: true }),
    /\.item-name\{[^}]*font-weight:800/
  );
});

test('removed, added and prepare labels toggle independently under their master', () => {
  const document = {
    ...ticket,
    changeNotice: true,
    changeItems: [
      {
        name: 'Removed meal',
        quantity: 1,
        changeAction: 'remove',
        voidReason: 'Only reason',
      },
      { name: 'Added meal', quantity: 2, changeAction: 'add' },
      { name: 'Pending meal', quantity: 3, changeAction: 'prepare' },
    ],
  };
  const normal = content(html('kot', document));
  assert.doesNotMatch(normal, /REMOVED — DO NOT PREPARE/);
  assert.match(normal, /class="kot-item cancelled"/);
  assert.match(normal, /NEW — PREPARE/);
  assert.match(normal, />PREPARE<\/p>/);
  for (const [key, pattern] of [
    ['showRemovedLabel', /REMOVED — DO NOT PREPARE/],
    ['showAddedLabel', /NEW — PREPARE/],
    ['showPrepareLabel', />PREPARE<\/p>/],
  ]) {
    assert.match(content(html('kot', document, { [key]: true })), pattern);
    assert.doesNotMatch(
      content(html('kot', document, { [key]: false })),
      pattern
    );
    assert.doesNotMatch(
      content(
        html('kot', document, { [key]: true, showItemChangeLabels: false })
      ),
      pattern
    );
  }
  assert.match(
    html('kot', document, { showItemChangeLabels: false }),
    /\.cancelled \.item-name,\.cancelled \.qty\{text-decoration:line-through/
  );
});

test('receipt financial text, notes, footer and secondary phone can be hidden individually', () => {
  const cases = [
    ['showItemNames', /Chicken biryani/],
    ['showQuantities', /class="bill-quantity">2</],
    ['showItemPrices', /₹440\.00/],
    ['showSubtotal', />Subtotal</],
    ['showDiscount', />Discount</],
    ['showTax', />Tax</],
    ['showTotal', />TOTAL</],
    ['showCoupon', /ONLY-COUPON/],
    ['showPaymentStatus', />UNPAID</],
    ['showPaymentDetails', />bank</],
    ['showAccountBalance', /Balance due|Collected|Due: 2026-12-31/],
    ['showGstNumber', /ONLY-GST/],
    ['showOrderNotes', /Serve starters first/],
    ['showItemNotes', /Less spicy/],
    ['showCustomerAlternatePhone', /9123456789/],
    ['showFooter', /Thank you for dining with us/],
  ];
  for (const [key, target] of cases) {
    assert.match(content(html('receipt', bill)), target, key);
    const hidden = content(html('receipt', bill, { [key]: false }));
    assert.doesNotMatch(hidden, target, key);
  }
  const secondaryHidden = content(
    html('receipt', bill, { showCustomerAlternatePhone: false })
  );
  assert.match(secondaryHidden, /9876543210/);
  for (const key of ['showCustomer', 'showCustomerPhone'])
    assert.doesNotMatch(
      content(html('receipt', bill, { [key]: false })),
      /9123456789|9876543210/
    );
  for (const kind of ['kot', 'receipt'])
    assert.doesNotMatch(
      content(html(kind, samplePrintDocument(kind), { showNotes: false })),
      /Less spicy|Serve starters first/
    );
});

test('fully hidden optional content leaves no empty layout containers and preserves safety markers', () => {
  const hidden = {
    ...Object.fromEntries(
      Object.keys(printVisibilityDefaults).map((key) => [key, false])
    ),
    showLogo: false,
    showStaff: false,
    showCustomer: false,
    showNotes: false,
    showAddress: false,
    showPhone: false,
    showPaymentQr: false,
  };
  for (const kind of ['kot', 'receipt']) {
    assert.equal(
      content(html(kind, kind === 'kot' ? ticket : bill, hidden)),
      ''
    );
    const sample = content(html(kind, undefined, hidden, { reprint: true }));
    assert.match(sample, /SAMPLE · NOT AN ORDER/);
    assert.match(sample, /REPRINT/);
    assert.match(
      content(html(kind, { ...bill, status: 'cancelled' }, hidden)),
      />CANCELLED<\/p>/
    );
    assert.match(
      content(html(kind, { ...bill, paymentStatus: 'refunded' }, hidden)),
      />REFUNDED<\/p>/
    );
  }
});

test('KOT payment QR encodes the current bill outstanding amount and identity, never kitchen totals', () => {
  const result = html('kot', ticket, { showPaymentQr: true });
  const expected = receiptPaymentQr(bill, recipient);
  assert.ok(result.includes(expected.dataUrl));
  assert.match(result, /Bill #987 · Amount due: ₹400\.00/);
  assert.doesNotMatch(content(result), /Amount due: ₹504\.00/);
  assert.equal(new URL(expected.payload).searchParams.get('tn'), 'Bill 987');
  assert.equal(new URL(expected.payload).searchParams.get('am'), '400.00');
  const kitchenReady = {
    ...ticket,
    status: 'ready',
    paymentOrder: { ...bill, status: 'completed' },
  };
  assert.match(
    html('kot', kitchenReady, { showPaymentQr: true }),
    /class="payment-qr-image"/
  );
  for (const change of [
    { paymentStatus: 'paid' },
    { paymentStatus: 'refunded' },
    { status: 'cancelled' },
    { totalCents: 0 },
  ])
    assert.doesNotMatch(
      html(
        'kot',
        { ...ticket, paymentOrder: { ...bill, ...change } },
        { showPaymentQr: true }
      ),
      /class="payment-qr-image"/
    );
});

test('KOT allocation guards suppress ambiguous splits, missing bills and removal-only notices', () => {
  assert.equal(kotPaymentBillId(ticket), bill.id);
  for (const document of [
    {
      ...ticket,
      items: [...ticket.items, { name: 'Split meal', billId: 'other-bill' }],
    },
    { ...ticket, items: [{ name: 'Legacy meal' }] },
    { ...ticket, items: [] },
    { ...ticket, removalNotice: true },
    { ...ticket, items: [{ ...ticket.items[0], voidedAt: '2026-01-01' }] },
    { ...ticket, items: [{ ...ticket.items[0], billStatus: 'cancelled' }] },
    { ...ticket, paymentOrder: { ...bill, id: 'wrong-bill' } },
  ])
    assert.doesNotMatch(
      html('kot', document, { showPaymentQr: true }),
      /class="payment-qr-image"/
    );
  const changed = {
    ...ticket,
    changeNotice: true,
    changeItems: [
      { billId: 'old-bill', changeAction: 'remove' },
      { billId: 'cancelled-bill', billStatus: 'cancelled' },
      ...ticket.items,
    ],
  };
  assert.equal(kotPaymentBillId(changed), bill.id);
  assert.match(
    html('kot', changed, { showPaymentQr: true }),
    /class="payment-qr-image"/
  );
});

test('profile QR toggles, sizes and text controls are independent and sample markers stay mandatory', () => {
  assert.doesNotMatch(html('kot', ticket), /class="payment-qr-image"/);
  assert.doesNotMatch(
    html('receipt', bill, { showPaymentQr: false }),
    /class="payment-qr-image"/
  );
  for (const kind of ['kot', 'receipt']) {
    const document = kind === 'kot' ? ticket : bill;
    for (const qrSizeMm of [25, 27, 30, 50]) {
      const result = html(kind, document, { showPaymentQr: true, qrSizeMm });
      assert.match(
        result,
        new RegExp(
          `payment-qr-image\\{[^}]*width:${qrSizeMm}mm;height:${qrSizeMm}mm`
        )
      );
    }
    for (const [key, target] of [
      ['showQrHeading', /Scan &amp; pay/],
      ['showQrAmount', /Amount due:/],
      ['showQrPayee', /Controls test payee/],
      ['showQrUpiId', /controls-test@bank/],
    ]) {
      const result = content(
        html(kind, document, { showPaymentQr: true, [key]: false })
      );
      assert.doesNotMatch(result, target);
      assert.match(result, /class="payment-qr-image"/);
    }
    const sample = content(
      html(kind, undefined, {
        showPaymentQr: true,
        showQrHeading: false,
        showQrAmount: false,
      })
    );
    assert.match(sample, /SAMPLE — NOT FOR PAYMENT/);
    assert.match(sample, /class="payment-qr-image"/);
  }
});

test('QR positions survive old-client saves and cannot inject layout styles', () => {
  for (const kind of ['receipt', 'kot']) {
    assert.equal(defaultPrintConfig[kind].qrPosition, 'bottom-center');
    for (const position of [
      'top-left',
      'top-center',
      'top-right',
      'bottom-left',
      'bottom-center',
      'bottom-right',
    ]) {
      const config = structuredClone(defaultPrintConfig);
      config[kind].qrPosition = position;
      assert.equal(parseStoredPrintConfig(config)[kind].qrPosition, position);
      const oldClient = structuredClone(config);
      delete oldClient[kind].qrPosition;
      assert.equal(
        mergePrintConfigUpdate(oldClient, config)[kind].qrPosition,
        position
      );
      const output = content(
        html(kind, kind === 'kot' ? ticket : bill, {
          showPaymentQr: true,
          qrPosition: position,
        })
      );
      assert.equal((output.match(/class="payment-qr-image"/g) || []).length, 1);
      assert.equal((output.match(/<h1>/g) || []).length, 1);
      const top = position.startsWith('top-');
      assert.equal(
        output.indexOf('class="payment-qr-image"') <
          output.indexOf('</header>'),
        top
      );
      if (!top)
        assert.ok(
          output.indexOf('class="payment-qr-image"') >
            output.indexOf('class="items"')
        );
      const settled = content(
        html(
          'receipt',
          { ...bill, paymentStatus: 'paid' },
          { qrPosition: position }
        )
      );
      assert.doesNotMatch(settled, /payment-qr-image|header-qr/);
      assert.match(settled, /<h1>Control restaurant<\/h1>/);
    }
    const invalid = structuredClone(defaultPrintConfig);
    invalid[kind].qrPosition = 'top-right; color:red';
    assert.equal(printConfigSchema.safeParse(invalid).success, false);
  }
});

test('combo headings and contents honor quantity and name visibility independently', () => {
  const meal = { id: 'combo', isCombo: true, name: 'Mandi duo', quantity: 2 };
  const combo = {
    ...bill,
    items: bill.items.map((item) => ({ ...item, meal })),
  };
  const printed = (options) => content(html('receipt', combo, options));
  assert.match(printed({}), /2 × Mandi duo/);
  const hiddenQuantity = printed({ showQuantities: false });
  assert.match(hiddenQuantity, /Mandi duo/);
  assert.doesNotMatch(hiddenQuantity, /2 × Mandi duo/);
  assert.doesNotMatch(printed({ showItemNames: false }), /Mandi duo/);
  assert.doesNotMatch(
    printed({
      showItemNames: false,
      showItemPrices: false,
      showQuantities: false,
      showNotes: false,
    }),
    /class="bill-item"/
  );
});

test('compact bills keep quantity and total while unit rates are optional', () => {
  const compact = content(html('receipt', bill));
  assert.match(compact, /class="bill-quantity">2</);
  assert.match(compact, /class="bill-amount">₹440\.00</);
  assert.doesNotMatch(compact, /class="bill-rate"|₹220\.00/);
  assert.match(
    content(html('receipt', bill, { showItemRates: true })),
    /class="bill-rate">₹220\.00</
  );
  assert.doesNotMatch(
    content(
      html('receipt', bill, { showItemRates: true, showItemPrices: false })
    ),
    /class="bill-rate"|class="bill-amount"/
  );
});
