import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { ReceiptRenderer } from '../src/render.js';
import { rasterize, DOT_WIDTH } from '../src/raster.js';
import {
  renderPrintDocument,
  samplePrintDocument,
} from '../../src/modules/printing/print-document.js';

const settings = {
  restaurantName: 'The Good Plate',
  address: 'Market Road, Mangaluru',
  phone: '90000 11111',
  gstNumber: '29ABCDE1234F1Z5',
};
const common = {
  customerName: 'Asha Rao',
  customerPhone: '9000012345',
  customerAlternatePhone: '+91 90000 67890',
  customerAddress: '12 Market Road, Mangaluru',
  assignedToName: 'Ravi',
  createdByName: 'Anu',
};
const kot = { ...samplePrintDocument('kot'), ...common };
const receipt = { ...samplePrintDocument('receipt'), ...common };
const changed = {
  ...kot,
  changeNotice: true,
  changedAt: '2026-01-01T13:05:00Z',
  changedByName: 'Anu',
  changeItems: [
    {
      name: 'Chicken fry',
      quantity: 1,
      changeAction: 'remove',
      voidedAt: '2026-01-01T13:05:00Z',
      originalKotNumber: 122,
      voidReason: 'Guest changed dish',
      billNumber: 45,
    },
    {
      name: 'Chicken tikka fry',
      quantity: 1,
      changeAction: 'add',
      notes: 'Less spicy',
      billNumber: 45,
    },
    { name: 'Pepsi', quantity: 1, changeAction: 'prepare', billNumber: 46 },
  ],
};
const long = {
  customerName: 'A very long guest name that must wrap fully',
  customerPhone: '+91 90000 12345',
  customerEmail: 'guest.with.a.long.address@example.test',
  customerAddress:
    'BuildingA'.repeat(12) + '\nThird floor, use the service entrance.',
  assignedToName: 'An exceptionally long staff name',
  tableName: 'Upper terrace family table 123',
  notes: 'First line of order instructions.\nSecond line must stay visible.',
};
const fixtures = [
  { key: 'kot', kind: 'kot', document: kot },
  { key: 'updated-kot', kind: 'kot', document: changed },
  { key: 'receipt', kind: 'receipt', document: receipt },
  {
    key: 'receipt-rates',
    kind: 'receipt',
    rates: true,
    document: {
      ...receipt,
      items: [
        {
          id: 'a',
          name: 'Mutton Mandi (Full)',
          quantity: 12,
          unitPriceCents: 220000,
          totalCents: 2640000,
        },
        {
          id: 'b',
          name: 'Chicken Mandi (Full)',
          quantity: 1,
          unitPriceCents: 80000,
          totalCents: 80000,
        },
      ],
    },
  },
  {
    key: 'account-qr',
    kind: 'receipt',
    document: {
      ...receipt,
      status: 'completed',
      accountBill: {
        status: 'open',
        collectedCents: 10400,
        outstandingCents: 40000,
        dueOn: '2026-12-31',
      },
    },
    paymentQr: {
      enabled: true,
      upiId: 'print-layout-test@bank',
      payeeName: 'The Good Plate',
    },
  },
  {
    key: 'kot-qr-large',
    kind: 'kot',
    qrSizeMm: 50,
    document: {
      ...kot,
      items: kot.items.map((item) => ({ ...item, billId: 'current-bill' })),
      paymentOrder: { ...receipt, id: 'current-bill' },
    },
    paymentQr: {
      enabled: true,
      upiId: 'print-layout-test@bank',
      payeeName: 'The Good Plate',
    },
  },
  {
    key: 'receipt-qr-small',
    kind: 'receipt',
    qrSizeMm: 25,
    document: receipt,
    paymentQr: {
      enabled: true,
      upiId: 'print-layout-test@bank',
      payeeName: 'The Good Plate',
    },
  },
  {
    key: 'long-kot',
    kind: 'kot',
    document: {
      ...changed,
      ...long,
      changeItems: changed.changeItems.map((item) => ({
        ...item,
        name: item.name + ' with an exceptionally long description',
        quantity: 123,
        voidReason: item.voidReason
          ? 'An extended cancellation explanation that must remain visible in full.'
          : undefined,
      })),
    },
  },
  {
    key: 'long-receipt',
    kind: 'receipt',
    document: {
      ...receipt,
      ...long,
      discountCents: 100000,
      taxCents: 10000000,
      totalCents: 2147483647,
      subtotalCents: 2137583647,
      items: [
        {
          name: 'A long menu item with custom sides, portion, extras and preparation instructions',
          quantity: 123,
          unitPriceCents: 17378728,
          totalCents: 2137583647,
          notes: 'No onions.\nPack the sauce separately.',
        },
      ],
      payments: [{ method: 'bank', amountCents: 12345 }],
      accountBill: {
        status: 'open',
        collectedCents: 12345,
        outstandingCents: 2147471302,
        dueOn: '2026-12-31',
      },
    },
    paymentQr: {
      enabled: true,
      upiId: 'long-restaurant-identifier-for-print-layout-testing@bank',
      payeeName: 'A restaurant with a longer account name',
    },
  },
];
const cases = [
  ...fixtures,
  {
    ...fixtures.find((item) => item.key === 'long-receipt'),
    key: 'long-receipt-rates',
    rates: true,
  },
].flatMap((fixture) =>
  [58, 80].flatMap((paperWidth) =>
    [12, 14, 16].map((fontSize) => ({
      ...fixture,
      paperWidth,
      fontSize,
      key: `${fixture.key}-${paperWidth}-${fontSize}`,
      html: renderPrintDocument({
        ...fixture,
        settings,
        config: {
          [fixture.kind]: {
            paperWidth,
            fontSize,
            showCustomer: true,
            showItemRates: !!fixture.rates,
            showRemovedLabel: true,
            showPaymentQr: !!fixture.paymentQr,
            qrSizeMm: fixture.qrSizeMm ?? 30,
          },
          paymentQr: fixture.paymentQr,
        },
      }),
    }))
  )
);

if (process.env.PRINT_LAYOUT_CAPTURE) {
  await mkdir(process.env.PRINT_LAYOUT_CAPTURE, { recursive: true });
  for (const fixture of cases)
    await writeFile(
      join(process.env.PRINT_LAYOUT_CAPTURE, fixture.key + '.html'),
      fixture.html
    );
  console.log(`Captured ${cases.length} original print documents.`);
} else {
  test('real thermal templates wrap at both widths and preserve readable text, quantities and QR geometry', async () => {
    const launchOptions =
      process.env.TEST_CHROME_CHANNEL === 'chrome' ? { channel: 'chrome' } : {};
    const browser = await chromium.launch({ headless: true, ...launchOptions });
    const renderer = new ReceiptRenderer({ launchOptions });
    const measured = [];
    try {
      for (const fixture of cases) {
        const width = ((fixture.paperWidth === 80 ? 72 : 52.5) * 96) / 25.4;
        const page = await browser.newPage({
          viewport: { width: Math.ceil(width), height: 800 },
          deviceScaleFactor: 1,
        });
        await page.route('**/*', (route) => route.abort());
        await page.emulateMedia({ media: 'print' });
        await page.setContent(fixture.html, { waitUntil: 'load' });
        const geometry = await page.evaluate(() => {
          const root = document.querySelector('#print-document'),
            box = root.getBoundingClientRect();
          const overflow = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            if (!walker.currentNode.textContent.trim()) continue;
            // pre-wrap intentionally hangs a line-ending space outside its
            // box; check every visible word instead of counting that whitespace.
            for (const word of walker.currentNode.textContent.matchAll(
              /\S+/gu
            )) {
              const range = document.createRange();
              range.setStart(walker.currentNode, word.index);
              range.setEnd(walker.currentNode, word.index + word[0].length);
              for (const rect of range.getClientRects()) {
                if (
                  rect.left < box.left - 1 ||
                  rect.right > box.right + 1 ||
                  rect.bottom > box.bottom + 1
                )
                  overflow.push(walker.currentNode.textContent);
              }
            }
          }
          const items = [...document.querySelectorAll('.kot-item')].map(
            (item) => {
              const name = item
                  .querySelector('.item-description')
                  .getBoundingClientRect(),
                qty = item.querySelector('.qty').getBoundingClientRect();
              return {
                nameRight: name.right,
                qtyLeft: qty.left,
                qtyRight: qty.right,
                font: getComputedStyle(item.querySelector('.item-name'))
                  .fontSize,
                weight: getComputedStyle(item.querySelector('.item-name'))
                  .fontWeight,
              };
            }
          );
          const image = document.querySelector('.payment-qr-image'),
            qr = image?.getBoundingClientRect();
          return {
            height: box.height,
            width: box.width,
            right: box.right,
            overflow,
            scrollWidth: root.scrollWidth,
            clientWidth: root.clientWidth,
            receiptRows: [
              ...root.querySelectorAll('.bill-item .bill-item-row'),
            ].map((row) => ({
              nameWidth: row.querySelector('.item-name').getBoundingClientRect()
                .width,
              amountEdge: row
                .querySelector('.bill-amount')
                .getBoundingClientRect().right,
            })),
            bodyFont: getComputedStyle(document.body).fontSize,
            items,
            qr: image
              ? {
                  width: qr.width,
                  height: qr.height,
                  loaded: image.complete && image.naturalWidth > 0,
                }
              : null,
            text: root.innerText,
          };
        });
        assert.deepEqual(
          geometry.overflow,
          [],
          `${fixture.key}: text clipped outside the printable region`
        );
        assert.ok(
          geometry.scrollWidth <= geometry.clientWidth + 1,
          fixture.key
        );
        assert.equal(geometry.bodyFont, `${fixture.fontSize}px`);
        for (const { nameWidth, amountEdge } of geometry.receiptRows) {
          assert.ok(
            nameWidth >= 4 * fixture.fontSize,
            fixture.key + ': item name squeezed'
          );
          assert.ok(
            Math.abs(amountEdge - geometry.right) < 1,
            fixture.key + ': misaligned amount'
          );
        }
        for (const item of geometry.items) {
          assert.equal(item.font, `${fixture.fontSize}px`);
          assert.equal(item.weight, '800');
          assert.ok(
            item.nameRight <= item.qtyLeft + 1,
            fixture.key + ': item overlaps quantity'
          );
          assert.ok(
            item.qtyRight <= geometry.right + 1,
            fixture.key + ': quantity clipped'
          );
        }
        assert.ok(geometry.text.includes(fixture.document.customerAddress));
        assert.ok(geometry.text.includes('Second phone:'));
        assert.ok(
          geometry.text.includes(fixture.document.customerAlternatePhone)
        );
        if (fixture.key.startsWith('updated-kot')) {
          for (const text of [
            'REMOVED',
            'DO NOT PREPARE',
            'NEW',
            'PREPARE',
            'Guest changed dish',
            'Previous KOT #122',
            'Bill #46',
          ])
            assert.ok(geometry.text.includes(text), text);
        }
        if (fixture.paymentQr) {
          assert.ok(geometry.qr.loaded);
          assert.ok(Math.abs(geometry.qr.width - geometry.qr.height) < 0.1);
          assert.ok(
            Math.abs(
              geometry.qr.width - ((fixture.qrSizeMm ?? 30) * 96) / 25.4
            ) < 0.2
          );
          assert.ok(geometry.text.includes(fixture.paymentQr.upiId));
        }
        await page.close();
        if (fixture.fontSize !== 14 || fixture.key.startsWith('long-'))
          continue;
        const png = await renderer.render({
          html: fixture.html,
          paperWidth: fixture.paperWidth,
        });
        const image = PNG.sync.read(png);
        assert.ok(Math.abs(image.width - DOT_WIDTH[fixture.paperWidth]) <= 2);
        const strips = rasterize(png, fixture.paperWidth);
        assert.equal(strips[1].readUInt16LE(11), DOT_WIDTH[fixture.paperWidth]);
        const measurement = {
          fixture: fixture.key,
          afterMm: Number((image.height / 8).toFixed(1)),
        };
        if (process.env.PRINT_LAYOUT_BASELINE) {
          const html = await readFile(
            join(process.env.PRINT_LAYOUT_BASELINE, fixture.key + '.html'),
            'utf8'
          );
          const before = PNG.sync.read(
            await renderer.render({ html, paperWidth: fixture.paperWidth })
          );
          measurement.beforeMm = Number((before.height / 8).toFixed(1));
          measurement.savedPercent = Number(
            ((1 - image.height / before.height) * 100).toFixed(1)
          );
          assert.ok(
            image.height < before.height,
            fixture.key + ': no paper saved'
          );
        }
        measured.push(measurement);
        if (process.env.PRINT_LAYOUT_OUTPUT) {
          await mkdir(process.env.PRINT_LAYOUT_OUTPUT, { recursive: true });
          await writeFile(
            join(process.env.PRINT_LAYOUT_OUTPUT, fixture.key + '.png'),
            png
          );
        }
      }
      console.table(measured);
    } finally {
      await renderer.close();
      await browser.close();
    }
  });
  test('hidden kitchen item fields collapse safely while visible quantities remain right aligned', async () => {
    const browser = await chromium.launch({
      headless: true,
      ...(process.env.TEST_CHROME_CHANNEL === 'chrome'
        ? { channel: 'chrome' }
        : {}),
    });
    try {
      for (const paperWidth of [58, 80]) {
        for (const fontSize of [12, 14, 16]) {
          for (const [showItemNames, showQuantities] of [
            [false, true],
            [true, false],
            [false, false],
          ]) {
            const page = await browser.newPage({
              viewport: {
                width: Math.ceil(((paperWidth === 58 ? 52.5 : 72) * 96) / 25.4),
                height: 800,
              },
            });
            await page.route('**/*', (route) => route.abort());
            await page.setContent(
              renderPrintDocument({
                kind: 'kot',
                document: kot,
                settings,
                config: {
                  kot: {
                    paperWidth,
                    fontSize,
                    showItemNames,
                    showQuantities,
                    showItemNotes: false,
                  },
                },
              })
            );
            const layout = await page.evaluate(() => {
              const root = document.querySelector('#print-document');
              const edge = root.getBoundingClientRect().right;
              return {
                hasItems: !!root.querySelector('section.items'),
                hasNames: !!root.querySelector('.item-name'),
                quantityEdges: [
                  ...root.querySelectorAll('.qty,.quantity-heading'),
                ].map((node) => edge - node.getBoundingClientRect().right),
                overflow: root.scrollWidth - root.clientWidth,
              };
            });
            assert.equal(layout.hasItems, showItemNames || showQuantities);
            assert.equal(layout.hasNames, showItemNames);
            assert.equal(layout.quantityEdges.length > 0, showQuantities);
            assert.ok(
              layout.quantityEdges.every((distance) => Math.abs(distance) < 1)
            );
            assert.ok(layout.overflow <= 1);
            await page.close();
          }
        }
      }
    } finally {
      await browser.close();
    }
  });
}
