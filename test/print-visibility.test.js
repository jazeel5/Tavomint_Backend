import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPrintConfig,
  mergePrintConfigUpdate,
  parseStoredPrintConfig,
  printConfigSchema,
} from '../src/modules/printing/print-config.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../src/modules/printing/print-document.js';
import { markPrintCopy } from '../src/modules/printing/printing.repository.js';

const kinds = ['kot', 'receipt'];
const visibilityFields = [
  'showRestaurantName',
  'showDocumentNumber',
  'showServiceType',
  'showTable',
  'showOrderNumber',
  'showDate',
  'showTime',
  'showCustomerName',
  'showCustomerPhone',
  'showCustomerAddress',
  'showCustomerEmail',
  'showKitchen',
  'showChangeNotice',
  'showItemChangeLabels',
  'showCancellationReason',
  'showPreviousKot',
  'showBillReference',
];
const settings = { restaurantName: 'Visibility Restaurant' };
const fixture = (kind) => ({
  ...samplePrintDocument(kind),
  number: 741,
  orderNumber: 852,
  tableName: 'Terrace table',
  kitchenName: 'Visibility kitchen',
  createdAt: '2026-01-15T10:05:00Z',
  customerName: 'Visibility guest',
  customerPhone: '91234 56789',
  customerAddress: 'Visibility street\nSecond floor',
  customerEmail: 'visibility@example.test',
  items: [
    {
      name: 'Visibility meal',
      quantity: 12,
      unitPriceCents: 10000,
      totalCents: 120000,
      notes: 'Visibility item note',
      billNumber: 963,
      originalKotNumber: 774,
    },
  ],
});

// Inspect printable content separately from document metadata and CSS.
const printed = (html) => html.match(/<main\b[^>]*>([^]*)<\/main>/)[1];
const render = (kind, profile = {}, document = fixture(kind), extra = {}) =>
  renderPrintDocument({
    kind,
    settings,
    document,
    config: { [kind]: { showCustomer: true, ...profile } },
    ...extra,
  });
const omitVisibility = (config) => {
  const result = structuredClone(config);
  for (const kind of kinds)
    for (const key of visibilityFields) delete result[kind][key];
  return result;
};
const hideOptional = {
  ...Object.fromEntries(visibilityFields.map((key) => [key, false])),
  showLogo: false,
  showAddress: false,
  showPhone: false,
  showStaff: false,
  showCustomer: false,
  showNotes: false,
  footer: '',
};

test('copies retain a mandatory reprint marker when every optional header is hidden', () => {
  for (const kind of kinds) {
    for (const profile of [{}, hideOptional]) {
      const original = render(kind, profile);
      const copy = markPrintCopy(original);
      assert.match(printed(copy), /<header><p class="flag">REPRINT<\/p>/);
      assert.equal((copy.match(/>REPRINT<\/p>/g) || []).length, 1);
      assert.equal(markPrintCopy(copy), copy);
      const added =
        profile === hideOptional
          ? '<header><p class="flag">REPRINT</p></header>'
          : '<p class="flag">REPRINT</p>';
      assert.equal(copy.replace(added, ''), original);
    }
  }
});

test('new visibility switches default on in both profiles and legacy settings', () => {
  const legacy = omitVisibility(defaultPrintConfig);
  const original = structuredClone(legacy);
  for (const config of [
    defaultPrintConfig,
    printConfigSchema.parse(legacy),
    parseStoredPrintConfig(legacy),
  ])
    for (const kind of kinds)
      for (const key of visibilityFields)
        assert.equal(config[kind][key], true, `${kind}.${key}`);
  assert.deepEqual(legacy, original);
});

test('visibility switches accept explicit false independently without coercion', () => {
  for (const kind of kinds) {
    const other = kind === 'kot' ? 'receipt' : 'kot';
    for (const key of visibilityFields) {
      const config = structuredClone(defaultPrintConfig);
      config[kind][key] = false;
      const parsed = printConfigSchema.parse(config);
      assert.equal(parsed[kind][key], false, `${kind}.${key}`);
      assert.equal(parsed[other][key], true, `${other}.${key}`);
      assert.equal(parseStoredPrintConfig(config)[kind][key], false);
      for (const invalid of [null, 'false', 'true', 0, 1, [], {}]) {
        config[kind][key] = invalid;
        assert.equal(
          printConfigSchema.safeParse(config).success,
          false,
          `${kind}.${key} must reject ${JSON.stringify(invalid)}`
        );
        assert.throws(() => mergePrintConfigUpdate(config, defaultPrintConfig));
      }
    }
  }
  const unknown = structuredClone(defaultPrintConfig);
  unknown.kot.showUnknownField = false;
  assert.equal(printConfigSchema.safeParse(unknown).success, false);
});

test('legacy full-profile updates preserve omitted visibility choices and explicit changes win', () => {
  const stored = structuredClone(defaultPrintConfig);
  for (const [index, key] of visibilityFields.entries()) {
    stored.kot[key] = index % 2 === 0;
    stored.receipt[key] = index % 2 !== 0;
  }
  const update = omitVisibility(defaultPrintConfig);
  update.kot.fontSize = 12;
  update.receipt.footer = 'Updated footer';
  const originalStored = structuredClone(stored);
  const originalUpdate = structuredClone(update);
  const merged = mergePrintConfigUpdate(update, stored);
  for (const kind of kinds)
    for (const key of visibilityFields)
      assert.equal(merged[kind][key], stored[kind][key], `${kind}.${key}`);
  assert.equal(merged.kot.fontSize, 12);
  assert.equal(merged.receipt.footer, 'Updated footer');
  assert.deepEqual(stored, originalStored);
  assert.deepEqual(update, originalUpdate);

  update.kot.showRestaurantName = false;
  update.receipt.showRestaurantName = true;
  const explicit = mergePrintConfigUpdate(update, stored);
  assert.equal(explicit.kot.showRestaurantName, false);
  assert.equal(explicit.receipt.showRestaurantName, true);
  assert.equal(
    mergePrintConfigUpdate(originalUpdate, omitVisibility(stored)).kot.showDate,
    true
  );
});

test('a malformed supplied profile cannot be repaired into an accepted legacy update', () => {
  for (const kind of kinds) {
    for (const invalid of [null, false, [], 'invalid']) {
      const update = structuredClone(defaultPrintConfig);
      update[kind] = invalid;
      assert.throws(() => mergePrintConfigUpdate(update, defaultPrintConfig));
    }
  }
});

test('restaurant name, document number, table and service type hide independently', () => {
  for (const kind of kinds) {
    const cases = [
      ['showRestaurantName', /Visibility Restaurant/, /Terrace table/],
      [
        'showDocumentNumber',
        new RegExp(`${kind === 'kot' ? 'KOT' : 'Bill'} #741`),
        /Terrace table/,
      ],
      ['showTable', /Terrace table/, /dine in/],
      ['showServiceType', /dine in/, /Terrace table/],
    ];
    const shown = printed(render(kind));
    for (const [key, target, retained] of cases) {
      assert.match(shown, target);
      const hidden = printed(render(kind, { [key]: false }));
      assert.doesNotMatch(hidden, target, `${kind}.${key}`);
      assert.match(
        hidden,
        retained,
        `${kind}.${key} must not hide other fields`
      );
    }
    const noTable = { ...fixture(kind), tableName: '' };
    assert.match(
      printed(render(kind, { showTable: false }, noTable)),
      /dine in/
    );
    assert.doesNotMatch(
      printed(render(kind, { showServiceType: false }, noTable)),
      /dine in/
    );
  }
});

test('date and time can be hidden independently in either profile', () => {
  for (const kind of kinds) {
    const date = /15 Jan 2026/;
    const time = /03:35\s+pm IST/;
    const shown = printed(render(kind));
    assert.match(shown, date);
    assert.match(shown, time);
    const dateHidden = printed(render(kind, { showDate: false }));
    assert.doesNotMatch(dateHidden, date);
    assert.match(dateHidden, time);
    const timeHidden = printed(render(kind, { showTime: false }));
    assert.match(timeHidden, date);
    assert.doesNotMatch(timeHidden, time);
    const bothHidden = printed(
      render(kind, { showDate: false, showTime: false })
    );
    assert.doesNotMatch(bothHidden, date);
    assert.doesNotMatch(bothHidden, time);
  }
});

test('hidden restaurant names and document numbers are absent from the browser print title', () => {
  for (const kind of kinds) {
    const title = (profile) =>
      render(kind, profile).match(/<title>([^]*?)<\/title>/)[1];
    assert.match(title({}), /Visibility Restaurant/);
    assert.match(title({}), /741/);
    assert.doesNotMatch(
      title({ showRestaurantName: false }),
      /Visibility Restaurant/
    );
    assert.match(title({ showRestaurantName: false }), /741/);
    assert.doesNotMatch(title({ showDocumentNumber: false }), /741/);
    assert.match(title({ showDocumentNumber: false }), /Visibility Restaurant/);
    assert.doesNotMatch(
      title({ showRestaurantName: false, showDocumentNumber: false }),
      /Visibility Restaurant|741/
    );
  }
});

test('KOT order and kitchen visibility do not change the document number or receipt content', () => {
  const shown = printed(render('kot'));
  assert.match(shown, /Order #852/);
  assert.match(shown, /Visibility kitchen/);
  assert.doesNotMatch(
    printed(render('kot', { showOrderNumber: false })),
    /Order #852/
  );
  assert.match(printed(render('kot', { showOrderNumber: false })), /KOT #741/);
  assert.doesNotMatch(
    printed(render('kot', { showKitchen: false })),
    /Visibility kitchen/
  );
  assert.match(printed(render('kot', { showKitchen: false })), /KOT #741/);
  const receipt = printed(render('receipt'));
  assert.doesNotMatch(
    receipt,
    /Order #852|Visibility kitchen|Previous KOT #774|Bill #963/
  );
  assert.equal(
    printed(
      render('receipt', {
        showOrderNumber: false,
        showKitchen: false,
        showChangeNotice: false,
        showItemChangeLabels: false,
        showPreviousKot: false,
        showBillReference: false,
      })
    ),
    receipt
  );
});

test('each customer field obeys its own switch and the customer master switch', () => {
  const fields = [
    ['showCustomerName', /Visibility guest/],
    ['showCustomerPhone', /91234 56789/],
    ['showCustomerAddress', /Visibility street\nSecond floor/],
    ['showCustomerEmail', /visibility@example\.test/],
  ];
  for (const kind of kinds) {
    const applicableFields = kind === 'kot' ? fields.slice(0, 3) : fields;
    const shown = printed(render(kind));
    for (const [key, target] of applicableFields) {
      assert.match(shown, target);
      const hidden = printed(render(kind, { [key]: false }));
      assert.doesNotMatch(hidden, target, `${kind}.${key}`);
      for (const [otherKey, otherTarget] of applicableFields)
        if (otherKey !== key) assert.match(hidden, otherTarget);
    }
    if (kind === 'kot') {
      assert.doesNotMatch(shown, /visibility@example\.test/);
      assert.equal(printed(render(kind, { showCustomerEmail: false })), shown);
    }
    const masterHidden = printed(render(kind, { showCustomer: false }));
    for (const [, target] of fields) assert.doesNotMatch(masterHidden, target);
    assert.doesNotMatch(masterHidden, /class="customer-details"/);
    const allHidden = printed(
      render(kind, Object.fromEntries(fields.map(([key]) => [key, false])))
    );
    assert.doesNotMatch(allHidden, /class="customer-details"/);
  }
});

test('change notices, item action labels, reasons and references are independent', () => {
  const document = {
    ...fixture('kot'),
    changeNotice: true,
    changeItems: [
      {
        ...fixture('kot').items[0],
        changeAction: 'remove',
        voidReason: 'Wrong preparation',
      },
      { name: 'Replacement meal', quantity: 1, changeAction: 'add' },
      { name: 'Pending meal', quantity: 2, changeAction: 'prepare' },
    ],
  };
  const shown = printed(render('kot', { showRemovedLabel: true }, document));
  const cases = [
    ['showChangeNotice', /UPDATED KOT/, /REMOVED — DO NOT PREPARE/],
    [
      'showItemChangeLabels',
      /REMOVED — DO NOT PREPARE|NEW — PREPARE|>PREPARE</,
      /UPDATED KOT/,
    ],
    ['showCancellationReason', /Wrong preparation/, /Previous KOT #774/],
    ['showPreviousKot', /Previous KOT #774/, /Bill #963/],
    ['showBillReference', /Bill #963/, /Previous KOT #774/],
  ];
  for (const [key, target, retained] of cases) {
    assert.match(shown, target);
    const hidden = printed(
      render('kot', { showRemovedLabel: true, [key]: false }, document)
    );
    assert.doesNotMatch(hidden, target, key);
    assert.match(hidden, retained);
    assert.match(hidden, /class="kot-item cancelled"/);
    assert.match(hidden, /Visibility meal/);
    assert.match(hidden, /class="qty">12<\/strong>/);
  }
  const removedOnly = {
    ...document,
    changeItems: document.changeItems.slice(0, 1),
  };
  assert.match(
    printed(render('kot', {}, removedOnly)),
    /REMOVAL NOTICE — DO NOT PREPARE/
  );
  assert.doesNotMatch(
    printed(render('kot', { showChangeNotice: false }, removedOnly)),
    /REMOVAL NOTICE — DO NOT PREPARE/
  );
});

test('hiding item cancellation labels retains cancelled line strikeout and quantities', () => {
  const document = {
    ...fixture('kot'),
    items: [{ ...fixture('kot').items[0], billStatus: 'cancelled' }],
  };
  const shown = printed(render('kot', { showRemovedLabel: true }, document));
  assert.match(shown, /class="removal-label">CANCELLED/);
  const hidden = render('kot', { showItemChangeLabels: false }, document);
  assert.doesNotMatch(printed(hidden), /CANCELLED/);
  assert.match(printed(hidden), /class="kot-item cancelled"/);
  assert.match(printed(hidden), /class="item-name">Visibility meal<\/strong>/);
  assert.match(printed(hidden), /class="qty">12<\/strong>/);
  assert.match(
    hidden,
    /\.cancelled \.item-name,\.cancelled \.qty\{[^}]*text-decoration:line-through/
  );
});

test('hiding cancellation and refund reasons retains overall status and payment markers', () => {
  for (const kind of kinds) {
    const cancelled = {
      ...fixture(kind),
      status: 'cancelled',
      cancellationReason: 'Visibility cancellation explanation',
    };
    assert.match(
      printed(render(kind, {}, cancelled)),
      /Visibility cancellation explanation/
    );
    const cancelledHidden = printed(
      render(kind, { showCancellationReason: false }, cancelled)
    );
    assert.doesNotMatch(cancelledHidden, /Visibility cancellation explanation/);
    assert.match(cancelledHidden, /class="flag">CANCELLED<\/p>/);
    const refunded = {
      ...fixture(kind),
      paymentStatus: 'refunded',
      refundReason: 'Visibility refund explanation',
    };
    assert.match(
      printed(render(kind, {}, refunded)),
      /Visibility refund explanation/
    );
    const refundedHidden = printed(
      render(kind, { showCancellationReason: false }, refunded)
    );
    assert.doesNotMatch(refundedHidden, /Visibility refund explanation/);
    assert.match(refundedHidden, /class="flag">REFUNDED<\/p>/);
    if (kind === 'receipt')
      assert.match(refundedHidden, /class="payment-status">REFUNDED<\/p>/);
  }
});

test('all hidden optional sections disappear while sample, reprint and status markers remain', () => {
  for (const kind of kinds) {
    const hidden = printed(render(kind, hideOptional));
    assert.doesNotMatch(
      hidden,
      /<header\b|class="metadata"|class="customer-details"|class="details-row item-context"/
    );
    assert.match(hidden, /Visibility meal/);
    const sample = printed(
      render(kind, hideOptional, undefined, {
        document: undefined,
        reprint: true,
      })
    );
    assert.match(sample, /SAMPLE · NOT AN ORDER/);
    assert.match(sample, /REPRINT/);
    const cancelled = printed(
      render(kind, hideOptional, { ...fixture(kind), status: 'cancelled' })
    );
    assert.match(cancelled, /class="flag">CANCELLED<\/p>/);
    const merged = printed(
      render(kind, hideOptional, { ...fixture(kind), status: 'merged' })
    );
    assert.match(merged, /MERGED BILL — NOT FOR PAYMENT/);
    if (kind === 'receipt')
      assert.match(hidden, /class="payment-status">UNPAID<\/p>/);
  }
});

test('visibility changes do not affect the other document profile', () => {
  for (const kind of kinds) {
    const other = kind === 'kot' ? 'receipt' : 'kot';
    const baseline = render(kind);
    const otherHidden = render(kind, {}, fixture(kind), {
      config: { [kind]: { showCustomer: true }, [other]: hideOptional },
    });
    assert.equal(otherHidden, baseline);
  }
});
