// One document renderer powers browser previews and the restaurant print agent.
// Values are text, never templates; external images, scripts and network loads
// are deliberately excluded from a print job.
import { receiptPaymentQr } from './upi-qr.js';
import { printVisibilityDefaults } from './print-config.js';

export const escapePrintHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]
  );

const money = (cents) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
  }).format(Number(cents || 0) / 100);
const human = (value) => String(value || '').replaceAll('_', ' ');
const stamp = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? []
    : [
        new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }).format(date),
        new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }).format(date) + ' IST',
      ];
};
const defaults = {
  ...printVisibilityDefaults,
  paperWidth: 80,
  fontSize: 14,
  boldText: true,
  showLogo: true,
  showStaff: true,
  showCustomer: true,
  showNotes: true,
  showAddress: true,
  showPhone: true,
  footer: 'Thank you for dining with us.',
};

export function samplePrintDocument(kind) {
  const common = {
    number: 123,
    orderNumber: 45,
    type: 'dine_in',
    tableName: 'Table 4',
    createdAt: '2026-01-01T13:00:00Z',
    createdByName: 'Cashier',
    assignedToName: 'Service team',
    customerName: 'Sample guest',
    customerPhone: '90000 00000',
    customerAddress: '12 Market Road, Mangaluru',
    notes: 'Serve starters first.',
    status: 'open',
    paymentStatus: 'unpaid',
    items: [
      {
        id: 'sample-1',
        name: 'Chicken biryani',
        quantity: 2,
        unitPriceCents: 22000,
        totalCents: 44000,
        notes: 'Less spicy',
        billNumber: 45,
      },
      {
        id: 'sample-2',
        name: 'Pepsi',
        quantity: 1,
        unitPriceCents: 4000,
        totalCents: 4000,
        notes: '',
        billNumber: 45,
      },
    ],
    payments: [],
    subtotalCents: 48000,
    discountCents: 0,
    taxCents: 2400,
    totalCents: 50400,
  };
  return kind === 'kot'
    ? { ...common, kitchenName: 'Main kitchen' }
    : { ...common, number: 45 };
}

function safeLogo(value) {
  return typeof value === 'string' &&
    value.length <= 140000 &&
    /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : null;
}

export function renderPrintDocument({
  kind,
  document,
  settings = {},
  config = {},
  reprint = false,
}) {
  if (!['kot', 'receipt'].includes(kind))
    throw new Error('Unknown print document kind.');
  const sample = !document;
  const doc = document || samplePrintDocument(kind);
  const kot = kind === 'kot';
  const profile = {
    ...defaults,
    ...(kot ? { showCustomer: false, footer: '' } : {}),
    ...config[kind],
  };
  // Keep style interpolation numeric even when invoked outside a validated API.
  const paperWidth = profile.paperWidth === 58 ? 58 : 80;
  const width = paperWidth === 80 ? 72 : 52.5;
  const margin = paperWidth === 80 ? 4 : 2.75;
  const fontSize = [12, 14, 16].includes(profile.fontSize)
    ? profile.fontSize
    : profile.fontSize === 18
      ? 16
      : 14;
  // Standard 14 px keeps the familiar 20 px kitchen item emphasis. Compact
  // and Large each move it by 2 px, instead of sharing a fixed minimum size.
  const itemSize = kot ? fontSize + 6 : fontSize;
  // Missing settings retain the existing thermal emphasis. Switching bold off
  // uses normal weight for every printed element, including semantic <strong>.
  const bold = profile.boldText !== false;
  const bodyWeight = bold ? 600 : 400;
  const strongWeight = bold ? 800 : 400;
  const noteWeight = bold ? 700 : 400;
  const issuer = (!kot && doc.invoiceIssuer) || settings;
  const esc = escapePrintHtml;
  const logo = profile.showLogo && safeLogo(config.logoDataUrl);
  const paragraph = (text, className = '') =>
    text
      ? `<p${className ? ` class="${className}"` : ''}>${esc(text)}</p>`
      : '';
  const pair = (label, value, className = '') =>
    `<div class="pair ${className}"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
  const note = (text) =>
    profile.showNotes && text ? paragraph(`Note: ${text}`, 'note') : '';
  const detail = (text, className = '') =>
    text
      ? `<span${className ? ` class="${className}"` : ''}>${esc(text)}</span>`
      : '';
  // Flex wrapping lets short fields share paper without fixed columns that
  // truncate a long guest name, address, kitchen name or timestamp on 58 mm.
  const row = (parts, className = '') => {
    const content = parts.filter(Boolean).join('');
    return content
      ? `<div class="details-row${className ? ` ${className}` : ''}">${content}</div>`
      : '';
  };
  // Change tickets retain historical lines only as display context. They are
  // never counted again as live bill items or as a second kitchen assignment.
  const printItems =
    kot && doc.changeNotice && Array.isArray(doc.changeItems)
      ? doc.changeItems
      : doc.items || [];
  const removalNotice =
    !!doc.removalNotice ||
    (kot &&
      doc.changeNotice &&
      printItems.length > 0 &&
      printItems.every(
        (item) =>
          item.voidedAt ||
          item.changeAction === 'remove' ||
          item.billStatus === 'cancelled'
      ));
  const items = printItems
    .map((item) => {
      if (kot) {
        const removed = !!item.voidedAt || item.changeAction === 'remove';
        const cancelled = removed || item.billStatus === 'cancelled';
        const actionLabel = !profile.showItemChangeLabels
          ? ''
          : cancelled
            ? paragraph(
                removed ? 'REMOVED — DO NOT PREPARE' : 'CANCELLED',
                'removal-label'
              )
            : item.changeAction === 'add'
              ? paragraph('NEW — PREPARE', 'addition-label')
              : item.changeAction === 'prepare'
                ? paragraph('PREPARE', 'addition-label')
                : '';
        const context = row(
          [
            removed
              ? profile.showCancellationReason &&
                detail(
                  item.voidReason ? `Reason: ${item.voidReason}` : '',
                  'removal-reason'
                )
              : profile.showNotes &&
                detail(item.notes ? `Note: ${item.notes}` : '', 'note'),
            profile.showPreviousKot &&
              item.originalKotNumber &&
              detail(`Previous KOT #${item.originalKotNumber}`, 'allocation'),
            profile.showBillReference &&
              item.billNumber &&
              Number(item.billNumber) !== Number(doc.orderNumber) &&
              detail(`Bill #${item.billNumber}`, 'allocation'),
          ],
          'item-context'
        );
        return `<div class="kot-item${cancelled ? ' cancelled' : ''}">${actionLabel ? `<div class="item-action">${actionLabel}</div>` : ''}<div class="item-description"><strong class="item-name">${profile.showItemChangeLabels && !removed && cancelled ? 'CANCELLED: ' : ''}${esc(item.name)}</strong>${context}</div><strong class="qty">${esc(item.quantity)}</strong></div>`;
      }
      return `<div class="bill-item"><strong class="item-name">${esc(item.name)}</strong><div class="pair"><span>${esc(item.quantity)} × ${esc(money(item.unitPriceCents))}</span><strong>${esc(money(item.totalCents))}</strong></div>${note(item.notes)}</div>`;
    })
    .join('');
  const status =
    doc.status === 'cancelled' && !(kot && doc.changeNotice && !removalNotice)
      ? 'CANCELLED'
      : doc.status === 'merged'
        ? 'MERGED BILL — NOT FOR PAYMENT'
        : doc.paymentStatus === 'refunded'
          ? 'REFUNDED'
          : '';
  const heading = row(
    [
      profile.showDocumentNumber &&
        `<h2>${kot ? 'KOT' : 'Bill'} #${esc(doc.number)}</h2>`,
      kot && profile.showKitchen && detail(doc.kitchenName, 'kitchen-name'),
    ],
    'document-heading'
  );
  const headerContent = `${logo ? `<img class="restaurant-logo" src="${esc(logo)}" alt="Restaurant logo">` : ''}${profile.showRestaurantName ? `<h1>${esc(issuer.restaurantName || 'Restaurant')}</h1>` : ''}${!kot && profile.showAddress ? paragraph(issuer.address) : ''}${!kot && profile.showPhone ? paragraph(issuer.phone) : ''}${!kot && issuer.gstNumber ? paragraph(`GSTIN: ${issuer.gstNumber}`) : ''}${sample ? '<p class="flag">SAMPLE · NOT AN ORDER</p>' : ''}${reprint ? '<p class="flag">REPRINT</p>' : ''}${heading}${kot && profile.showChangeNotice && removalNotice ? paragraph('REMOVAL NOTICE — DO NOT PREPARE', 'flag') : kot && profile.showChangeNotice && (doc.changeNotice || printItems.some((item) => item.voidedAt || item.changeAction === 'remove')) ? paragraph('UPDATED KOT', 'change-flag') : ''}${status ? paragraph(status, 'flag') : ''}`;
  const header = headerContent ? `<header>${headerContent}</header>` : '';
  const serviceRow = row(
    [
      profile.showTable && detail(doc.tableName, 'service-name'),
      profile.showServiceType &&
        detail(
          human(doc.type),
          profile.showTable && doc.tableName ? 'service-type' : 'service-name'
        ),
    ],
    'service-row'
  );
  const dateRow = row(
    [
      kot &&
        profile.showOrderNumber &&
        doc.orderNumber != null &&
        detail(`Order #${doc.orderNumber}`),
      ...stamp(
        kot
          ? doc.changedAt || doc.createdAt
          : doc.invoiceIssuedAt || doc.createdAt
      ).map(
        (text, index) =>
          (index === 0 ? profile.showDate : profile.showTime) && detail(text)
      ),
    ],
    'date-row'
  );
  const staffRow = profile.showStaff
    ? row(
        [
          kot &&
            (removalNotice || doc.changeNotice) &&
            detail(`Changed by: ${doc.changedByName || 'Staff'}`),
          kot && doc.createdByName && detail(`Sent by: ${doc.createdByName}`),
          doc.assignedToName && detail(`Staff: ${doc.assignedToName}`),
        ],
        'staff-row'
      )
    : '';
  const metadataContent = serviceRow + dateRow + staffRow;
  const metadata = metadataContent
    ? `<section class="metadata">${metadataContent}</section>`
    : '';
  const customerDetails = profile.showCustomer
    ? row(
        [
          profile.showCustomerName &&
            doc.customerName &&
            detail(`${kot ? 'Name' : 'Guest'}: ${doc.customerName}`),
          profile.showCustomerPhone &&
            doc.customerPhone &&
            detail(`${kot ? 'Phone: ' : ''}${doc.customerPhone}`),
          profile.showCustomerPhone &&
            doc.customerAlternatePhone &&
            detail(`Second phone: ${doc.customerAlternatePhone}`),
        ],
        'customer-row'
      ) +
      (!kot && profile.showCustomerEmail ? paragraph(doc.customerEmail) : '') +
      (profile.showCustomerAddress
        ? paragraph(
            doc.customerAddress
              ? `${kot ? 'Address: ' : ''}${doc.customerAddress}`
              : ''
          )
        : '')
    : '';
  const customer = customerDetails
    ? `<section class="customer-details" aria-label="Customer details">${customerDetails}</section>`
    : '';
  const itemHeading = kot
    ? '<div class="kot-items-heading"><span>Item</span><span class="quantity-heading">Qty.</span></div>'
    : '';
  const totals = kot
    ? ''
    : `<section class="totals">${pair('Subtotal', money(doc.subtotalCents))}${Number(doc.discountCents) > 0 ? pair('Discount', '−' + money(doc.discountCents)) : ''}${pair('Tax', money(doc.taxCents))}${pair('TOTAL', money(doc.totalCents), 'grand-total')}${doc.couponCode ? paragraph(`Coupon: ${doc.couponCode}`) : ''}</section><section class="payment">${paragraph(human(doc.paymentStatus).toUpperCase(), 'payment-status')}${(doc.payments || []).map((p) => pair(human(p.method), money(p.amountCents))).join('')}${doc.accountBill ? pair('Collected', money(doc.accountBill.collectedCents)) + pair('Balance due', money(doc.accountBill.outstandingCents)) + paragraph(doc.accountBill.dueOn ? `Due: ${doc.accountBill.dueOn}` : '') : ''}</section>`;
  const paymentQr = !kot && receiptPaymentQr(doc, config.paymentQr, { sample });
  const qrSection = paymentQr
    ? `<section class="payment-qr" aria-label="UPI payment QR">${paragraph(paymentQr.sample ? 'SAMPLE — NOT FOR PAYMENT' : 'Scan & pay with any UPI app', 'payment-qr-title')}${paymentQr.sample ? paragraph('Preview only · this QR cannot make a payment.') : paragraph(`Amount due: ${money(paymentQr.amountCents)}`)}<img class="payment-qr-image" src="${paymentQr.dataUrl}" alt="${paymentQr.sample ? 'Nonpayable sample QR' : 'UPI payment QR'}">${paragraph(paymentQr.payeeName, 'payment-qr-recipient')}${paragraph(paymentQr.upiId, 'payment-qr-upi')}</section>`
    : '';
  const legacy =
    !kot &&
    !doc.invoiceIssuer &&
    (doc.status === 'completed' ||
      ['paid', 'refunded'].includes(doc.paymentStatus));
  const footer = `${note(doc.notes)}${profile.showCancellationReason ? paragraph(doc.cancellationReason ? `Cancellation: ${doc.cancellationReason}` : '', 'note') + paragraph(doc.refundReason ? `Refund: ${doc.refundReason}` : '', 'note') : ''}${legacy ? paragraph('Legacy bill: current restaurant details are shown.', 'legacy') : ''}${profile.footer ? `<footer>${esc(profile.footer)}</footer>` : ''}`;
  const title = `${kot ? 'KOT' : 'Bill'}${profile.showDocumentNumber ? ` ${doc.number}` : ''}${profile.showRestaurantName ? ` · ${issuer.restaurantName || 'Restaurant'}` : ''}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${esc(title)}</title><style>
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#000}
body{font-family:Arial,Helvetica,sans-serif;font-size:${fontSize}px;font-weight:${bodyWeight};line-height:1.25;-webkit-print-color-adjust:exact;print-color-adjust:exact}
#print-document{width:${width}mm;max-width:100%;margin:0 auto;padding:0 0 1mm;overflow-wrap:anywhere}
header{text-align:center;padding:0 0 0.65mm;border-bottom:2px solid #000}
h1{font-size:${fontSize + 4}px;line-height:1.15;margin:0 0 0.4mm;font-weight:${strongWeight}}
h2{font-size:${fontSize + 3}px;line-height:1.2;margin:0;font-weight:${strongWeight}}
p{margin:0.35mm 0;white-space:pre-wrap}
.restaurant-logo{display:block;max-width:36mm;max-height:14mm;width:auto;height:auto;object-fit:contain;margin:0 auto 0.5mm}
.details-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;column-gap:2mm;row-gap:0.15mm;margin:0.35mm 0}
.details-row>*{min-width:0;max-width:100%;white-space:pre-wrap}
.document-heading{margin-top:0.6mm;justify-content:center}
.metadata,.customer-details{padding:0.5mm 0 0.65mm;border-bottom:2px solid #000}
.kitchen-name{font-weight:${strongWeight}}
.service-name{font-size:${fontSize + 2}px;font-weight:${strongWeight};text-transform:capitalize}
.service-type{text-transform:capitalize}
.pair{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:2mm;margin:0.35mm 0}
.pair>strong{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.items{padding:0;border-bottom:2px solid #000}
.kot-item,.kot-items-heading{display:grid;grid-template-columns:minmax(0,1fr) minmax(8mm,max-content);column-gap:2mm;align-items:start}
.kot-item{padding:0.8mm 0;break-inside:avoid}
.kot-items-heading{padding-top:0.5mm;break-after:avoid}
.quantity-heading,.qty{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.qty{font-size:${itemSize}px;font-weight:${strongWeight};line-height:1.25}
.item-action{grid-column:1/-1}
.item-name{font-size:${itemSize}px;font-weight:${strongWeight};line-height:1.25;display:block}
.item-description{min-width:0}
.note{font-size:${fontSize}px;font-weight:${noteWeight};margin-top:0.35mm;white-space:pre-wrap}
.item-context{justify-content:flex-start;margin-top:0.35mm}
.item-context .note{margin:0}
.allocation{font-size:${fontSize}px}
.bill-item{padding:0.8mm 0;break-inside:avoid}
.bill-item .pair{margin:0.3mm 0 0}
.bill-item+.bill-item,.kot-item+.kot-item{border-top:1px dashed #000}
.totals,.payment{padding:0.65mm 0;border-bottom:2px solid #000}
.payment-qr{text-align:center;padding:1mm 0;border-bottom:2px solid #000;break-inside:avoid}
.payment-qr-title,.payment-qr-recipient{font-weight:${strongWeight}}
.payment-qr-image{display:block;width:${paperWidth === 58 ? 46 : 52}mm;height:${paperWidth === 58 ? 46 : 52}mm;max-width:100%;object-fit:contain;image-rendering:pixelated;margin:0 auto;background:#fff}
.payment-qr-upi{overflow-wrap:anywhere}
.grand-total{font-size:${fontSize + 4}px;font-weight:${strongWeight};padding-top:0.65mm;border-top:2px solid #000}
.payment-status,.flag,.change-flag{font-weight:${strongWeight}}
.flag{border:2px solid #000;padding:0.5mm;margin:0.5mm 0}
.change-flag{margin:0.35mm 0}
.cancelled .item-name,.cancelled .qty{text-decoration:line-through;text-decoration-thickness:2px}
.removal-label,.addition-label{font-weight:${strongWeight};font-size:${fontSize}px}
.removal-reason{font-weight:${noteWeight};font-size:${fontSize}px}
.legacy{font-size:${Math.max(12, fontSize - 2)}px}
footer{text-align:center;white-space:pre-wrap;padding-top:0.75mm;font-size:${fontSize}px;font-weight:${bodyWeight}}
strong{font-weight:${strongWeight}}
@media print{@page{size:portrait;margin:0 ${margin}mm}html,body{display:block;width:auto;height:auto;min-height:0;margin:0;padding:0;overflow:visible}#print-document{margin:0;width:${width}mm;max-width:100%;height:auto;max-height:none;overflow:visible}}
</style></head><body><main id="print-document" class="${kind}" data-paper-width="${paperWidth}">${header}${metadata}${customer}<section class="items">${itemHeading}${items}</section>${totals}${qrSection}${footer}</main></body></html>`;
}
