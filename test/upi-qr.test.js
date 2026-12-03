import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import {
  defaultPrintConfig,
  mergePrintConfigUpdate,
  parseStoredPrintConfig,
  paymentQrSchema,
  printConfigSchema,
} from '../src/modules/printing/print-config.js';
import {
  PAYMENT_QR_PREVIEW,
  qrPngDataUrl,
  receiptAmountDue,
  receiptPaymentQr,
} from '../src/modules/printing/upi-qr.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';

// Isolated test data only. The application's default recipient stays empty.
const recipient = {
  enabled: true,
  upiId: 'receipt-test@bank',
  payeeName: 'Test Café & Kitchen',
};
const bill = (changes = {}) => ({
  ...samplePrintDocument('receipt'),
  id: '52845843-7df9-4a38-aef8-ea74183b9ce2',
  ...changes,
});
const render = (document, paymentQr = recipient, extra = {}) =>
  renderPrintDocument({
    kind: 'receipt',
    document,
    config: { paymentQr },
    ...extra,
  });

test('payment settings stay disabled and blank on existing installations and preserve values for older clients', () => {
  assert.deepEqual(defaultPrintConfig.paymentQr, {
    enabled: false,
    upiId: '',
    payeeName: '',
  });
  const legacy = structuredClone(defaultPrintConfig);
  delete legacy.paymentQr;
  assert.deepEqual(
    printConfigSchema.parse(legacy).paymentQr,
    defaultPrintConfig.paymentQr
  );
  assert.deepEqual(
    parseStoredPrintConfig(legacy).paymentQr,
    defaultPrintConfig.paymentQr
  );
  const stored = { ...defaultPrintConfig, paymentQr: recipient };
  assert.deepEqual(mergePrintConfigUpdate(legacy, stored).paymentQr, recipient);
  assert.deepEqual(
    mergePrintConfigUpdate(defaultPrintConfig, stored).paymentQr,
    defaultPrintConfig.paymentQr
  );
  assert.deepEqual(stored.paymentQr, recipient);
  assert.equal(Object.hasOwn(legacy, 'paymentQr'), false);
});

test('payment configuration validates the recipient without accepting links, injected parameters or missing enabled fields', () => {
  assert.deepEqual(
    paymentQrSchema.parse({
      ...recipient,
      upiId: '  receipt-test@bank  ',
      payeeName: '  Test Café & Kitchen  ',
    }),
    recipient
  );
  for (const upiId of [
    'no-handle',
    'test @bank',
    '@bank',
    'test@',
    'test@@bank',
    'upi://pay?pa=test@bank',
    'test@bank&am=1',
    'x'.repeat(101),
  ]) {
    assert.equal(
      paymentQrSchema.safeParse({ ...recipient, upiId }).success,
      false,
      upiId
    );
  }
  for (const invalid of [
    { ...recipient, enabled: 'true' },
    { ...recipient, upiId: '' },
    { ...recipient, payeeName: '   ' },
    { ...recipient, payeeName: 'Line one\nLine two' },
    { ...recipient, payeeName: '\ud800' },
    { ...recipient, payeeName: 'x'.repeat(101) },
    { ...recipient, amountCents: 100 },
    null,
  ])
    assert.equal(paymentQrSchema.safeParse(invalid).success, false);
  assert.equal(
    paymentQrSchema.safeParse(defaultPrintConfig.paymentQr).success,
    true
  );
  assert.throws(() =>
    mergePrintConfigUpdate(
      { ...defaultPrintConfig, paymentQr: null },
      defaultPrintConfig
    )
  );
});

test('UPI request encodes the real recipient, exact paise balance and INR without customer contact information', () => {
  const doc = bill({ totalCents: 10901, payments: [{ amountCents: 101 }] });
  const qr = receiptPaymentQr(doc, recipient);
  assert.equal(qr.amountCents, 10800);
  const uri = new URL(qr.payload);
  assert.equal(uri.protocol, 'upi:');
  assert.equal(uri.hostname, 'pay');
  assert.equal(uri.searchParams.get('pa'), recipient.upiId);
  assert.equal(uri.searchParams.get('pn'), recipient.payeeName);
  assert.equal(uri.searchParams.get('am'), '108.00');
  assert.equal(uri.searchParams.get('cu'), 'INR');
  assert.equal(uri.searchParams.get('tn'), 'Bill 45');
  assert.match(uri.searchParams.get('tr'), /^TAV[a-f0-9]{32}$/);
  assert.doesNotMatch(qr.payload, /Sample%20guest|90000|Market/);
  assert.equal(receiptPaymentQr(doc, recipient).payload, qr.payload);
  assert.notEqual(
    receiptPaymentQr({ ...doc, totalCents: 10902 }, recipient).payload,
    qr.payload
  );
  assert.equal(
    new URL(
      receiptPaymentQr(bill({ totalCents: 1 }), recipient).payload
    ).searchParams.get('am'),
    '0.01'
  );
});

test('credit QR uses outstanding balance and ignores voided collections without requesting the full bill again', () => {
  const doc = bill({
    status: 'completed',
    accountBill: {
      status: 'open',
      collectedCents: 10401,
      outstandingCents: 39999,
    },
  });
  const original = structuredClone(doc);
  assert.equal(receiptAmountDue(doc), 39999);
  assert.equal(
    new URL(receiptPaymentQr(doc, recipient).payload).searchParams.get('am'),
    '399.99'
  );
  assert.match(render(doc), /Amount due: ₹399\.99/);
  assert.deepEqual(doc, original);
  assert.equal(
    receiptAmountDue(
      bill({
        totalCents: 100,
        payments: [{ amountCents: 25 }, { amountCents: 50, voided: true }],
      })
    ),
    75
  );
});

test('only positive unpaid bills may contain a payable QR, never kitchen tickets or settled and invalid bills', () => {
  const excluded = [
    { paymentStatus: 'paid' },
    { paymentStatus: 'refunded' },
    { status: 'cancelled' },
    { status: 'merged' },
    { status: 'unknown' },
    { totalCents: 0 },
    { totalCents: -1 },
    { totalCents: 0.5 },
    { totalCents: Number.NaN },
    { totalCents: '100' },
    { payments: [{ amountCents: 50400 }] },
    { payments: [{ amountCents: 50401 }] },
    { payments: [{ amountCents: -1 }] },
    { accountBill: { status: 'paid', outstandingCents: 10 } },
    { accountBill: { status: 'refunded', outstandingCents: 10 } },
    { accountBill: { status: 'open', outstandingCents: 0 } },
    { accountBill: { status: 'open', outstandingCents: 50401 } },
    { accountBill: { status: 'open', outstandingCents: '100' } },
  ];
  for (const values of excluded) {
    assert.equal(
      receiptPaymentQr(bill(values), recipient),
      null,
      JSON.stringify(values)
    );
    assert.doesNotMatch(render(bill(values)), /class="payment-qr"/);
  }
  for (const payments of [[null], {}]) {
    assert.equal(receiptPaymentQr(bill({ payments }), recipient), null);
  }
  assert.equal(
    receiptPaymentQr(bill(), { ...recipient, enabled: false }),
    null
  );
  assert.equal(receiptPaymentQr(bill(), { ...recipient, upiId: '' }), null);
  assert.doesNotMatch(
    render(bill(), defaultPrintConfig.paymentQr),
    /class="payment-qr"/
  );
  assert.doesNotMatch(
    render(bill(), recipient, { kind: 'kot' }),
    /class="payment-qr"/
  );
});

test('sample previews contain a nonpayable QR and recipient text stays escaped below the image', () => {
  const safe = {
    ...recipient,
    payeeName: '<img src=x onerror=alert(1)> & Café',
  };
  const qr = receiptPaymentQr(bill(), safe, { sample: true });
  assert.equal(qr.payload, PAYMENT_QR_PREVIEW);
  assert.doesNotMatch(qr.payload, /upi:|pa=|am=|@/);
  const sample = render(undefined, safe);
  assert.match(sample, /SAMPLE — NOT FOR PAYMENT/);
  assert.match(sample, /class="payment-qr-image"/);
  assert.match(sample, /&lt;img src=x onerror=alert\(1\)&gt; &amp; Café/);
  assert.doesNotMatch(sample, /<img src=x|upi:\/\/pay/);
  assert.ok(
    sample.indexOf('class="payment-qr-image"') <
      sample.indexOf('class="payment-qr-recipient"')
  );
  const real = render(bill(), recipient);
  assert.match(real, /Scan &amp; pay with any UPI app/);
  assert.match(real, /default-src 'none'; img-src data:/);
  assert.doesNotMatch(real, /<script|https?:\/\//);
});

test('generated PNG preserves the QR matrix, solid black modules and the complete four-module white quiet zone', () => {
  const qr = receiptPaymentQr(bill(), recipient);
  const encoded = qr.dataUrl.split(',')[1];
  const bytes = Buffer.from(encoded, 'base64');
  assert.deepEqual(
    [...bytes.subarray(0, 8)],
    [137, 80, 78, 71, 13, 10, 26, 10]
  );
  const png = PNG.sync.read(bytes);
  const modules = QRCode.create(qr.payload, {
    errorCorrectionLevel: 'M',
  }).modules;
  assert.equal(png.width, png.height);
  const scale = png.width / (modules.size + 8);
  assert.ok(Number.isInteger(scale) && scale >= 4);
  let black = 0;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const row = Math.floor(y / scale) - 4,
        col = Math.floor(x / scale) - 4;
      const dark =
        row >= 0 &&
        col >= 0 &&
        row < modules.size &&
        col < modules.size &&
        modules.get(row, col);
      const offset = (y * png.width + x) * 4;
      const expected = dark ? 0 : 255;
      assert.equal(png.data[offset], expected);
      assert.equal(png.data[offset + 1], expected);
      assert.equal(png.data[offset + 2], expected);
      assert.equal(png.data[offset + 3], 255);
      if (dark) black++;
    }
  }
  assert.ok(black > 0);
  assert.ok(bytes.length < 100 * 1024);
  for (const paperWidth of [58, 80]) {
    const html = renderPrintDocument({
      kind: 'receipt',
      document: bill(),
      config: { paymentQr: recipient, receipt: { paperWidth } },
    });
    assert.match(
      html,
      new RegExp(
        `payment-qr-image\\{[^}]*width:${paperWidth === 58 ? 46 : 52}mm`
      )
    );
    assert.match(html, /break-inside:avoid/);
    assert.match(html, /image-rendering:pixelated/);
  }
  assert.throws(() => qrPngDataUrl('x'.repeat(2001)));
});
