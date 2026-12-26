// One document renderer powers browser previews and the restaurant print agent.
// Values are text, never templates; external images, scripts and network loads
// are deliberately excluded from a print job.
import { receiptPaymentQr, kotPaymentBillId } from './upi-qr.js';
import { printVisibilityDefaults } from './print-config.js';

export const escapePrintHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]
  );

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
});
const money = (cents) => inr.format(Number(cents || 0) / 100);

// Rate and amount columns share their widest values across all rows. Reserve
// enough space for a readable name or put it above the numeric row. Even the
// latter can overflow narrow paper for very large Indian-grouped amounts.
function priceLayout(items, profile, widthMm, fontSize) {
  if (!profile.showItemPrices) return '';
  let qty = 3,
    rate = 4,
    amount = 7; // Include Qty, Rate and Amount headings.
  const units = (cents) => {
    const text = money(cents);
    return text.length - (text.match(/[.,]/g) || []).length / 2;
  };
  for (const item of items) {
    if (
      item.meal?.isCombo ||
      (item.isComplimentary && !profile.showComplimentary)
    )
      continue;
    qty = Math.max(qty, String(item.quantity).length);
    if (profile.showItemRates)
      rate = Math.max(rate, units(item.unitPriceCents));
    amount = Math.max(amount, units(item.totalCents));
  }
  // Arial tabular figures are about 0.56 em. Allow for bold and font fallback.
  const numericEm =
    0.6 *
    (amount +
      (profile.showItemRates ? rate : 0) +
      (profile.showQuantities ? qty : 0));
  const gaps =
    1 + Number(profile.showQuantities) + Number(profile.showItemRates);
  const usablePx = ((widthMm - 1.2 * gaps) * 96) / 25.4;
  if (usablePx >= (numericEm + 4) * fontSize) return '';
  const size = Math.min(fontSize, Math.floor(usablePx / numericEm));
  return `.receipt .bill-item-row .item-name{grid-column:1/-1}
.receipt .bill-item-row :is(.bill-quantity,.bill-rate,.bill-amount){font-size:${size}px}`;
}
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
  qrSizeMm: 30,
  showPaymentQr: true,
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
    roundOffEnabled: true,
    roundOffCents: 0,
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
    showComplimentary: kot,
    ...(kot ? { showCustomer: false, showPaymentQr: false, footer: '' } : {}),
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
  const itemSize = fontSize;
  // Item names have their own emphasis without enlarging kitchen rows.
  const bold = profile.boldText !== false;
  const bodyWeight = bold ? 600 : 400;
  const strongWeight = bold ? 800 : 400;
  const noteWeight = bold ? 700 : 400;
  const itemWeight = (profile.itemBoldText ?? (kot || bold)) ? 800 : 400;
  const qrSizeMm =
    Number.isInteger(profile.qrSizeMm) &&
    profile.qrSizeMm >= 25 &&
    profile.qrSizeMm <= 50
      ? profile.qrSizeMm
      : 30;
  const issuer = (!kot && doc.invoiceIssuer) || settings;
  const esc = escapePrintHtml;
  const logo = profile.showLogo && safeLogo(config.logoDataUrl);
  const paragraph = (text, className = '') =>
    text
      ? `<p${className ? ` class="${className}"` : ''}>${esc(text)}</p>`
      : '';
  const pair = (label, value, className = '') =>
    `<div class="pair ${className}"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
  const note = (text, field = 'showItemNotes') =>
    profile.showNotes && profile[field] && text
      ? paragraph(`Note: ${text}`, 'note')
      : '';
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
  const receiptGroups = new Map();
  if (!kot)
    for (const item of printItems) {
      const key = item.meal?.isCombo ? item.meal.id : item.id;
      if (!receiptGroups.has(key)) receiptGroups.set(key, []);
      receiptGroups.get(key).push(item);
    }
  const printedMeals = new Set();
  const items = (kot ? printItems : [...receiptGroups.values()].flat())
    .filter((item) => !item.isComplimentary || profile.showComplimentary)
    .map((item) => {
      if (kot) {
        const removed = !!item.voidedAt || item.changeAction === 'remove';
        const cancelled = removed || item.billStatus === 'cancelled';
        const actionLabel = !profile.showItemChangeLabels
          ? ''
          : cancelled && profile.showRemovedLabel
            ? paragraph(
                removed ? 'REMOVED — DO NOT PREPARE' : 'CANCELLED',
                'removal-label'
              )
            : !cancelled &&
                item.changeAction === 'add' &&
                profile.showAddedLabel
              ? paragraph('NEW — PREPARE', 'addition-label')
              : !cancelled &&
                  item.changeAction === 'prepare' &&
                  profile.showPrepareLabel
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
                profile.showItemNotes &&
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
        const name = profile.showItemNames
          ? `<strong class="item-name">${esc(item.name + (item.isComplimentary ? ' · Complimentary' : ''))}</strong>`
          : '';
        const description =
          name || context
            ? `<div class="item-description">${name}${context}</div>`
            : '';
        const quantity = profile.showQuantities
          ? `<strong class="qty">${esc(item.quantity)}</strong>`
          : '';
        return actionLabel || description || quantity
          ? `<div class="kot-item${cancelled ? ' cancelled' : ''}${!profile.showQuantities ? ' no-quantity' : ''}">${actionLabel ? `<div class="item-action">${actionLabel}</div>` : ''}${description}${quantity}</div>`
          : '';
      }
      const name = profile.showItemNames
        ? `<strong class="item-name">${esc(item.name + (item.isComplimentary ? ' · Complimentary' : ''))}</strong>`
        : '';
      if (item.meal?.isCombo) {
        const group = receiptGroups.get(item.meal.id);
        const heading = !printedMeals.has(item.meal.id)
          ? row(
              [
                profile.showItemNames &&
                  detail(
                    profile.showQuantities
                      ? `${item.meal.quantity} × ${item.meal.name}`
                      : item.meal.name
                  ),
                profile.showItemPrices &&
                  detail(
                    money(group.reduce((sum, line) => sum + line.totalCents, 0))
                  ),
              ],
              'combo-heading'
            )
          : '';
        printedMeals.add(item.meal.id);
        const content =
          heading +
          row([name, profile.showQuantities && detail(item.quantity)]) +
          note(item.notes);
        return content ? `<div class="bill-item">${content}</div>` : '';
      }
      const cells = `${name}${profile.showQuantities ? `<span class="bill-quantity">${esc(item.quantity)}</span>` : ''}${profile.showItemPrices && profile.showItemRates ? `<span class="bill-rate">${esc(money(item.unitPriceCents))}</span>` : ''}${profile.showItemPrices ? `<strong class="bill-amount">${esc(money(item.totalCents))}</strong>` : ''}`;
      const content =
        (cells ? `<div class="bill-item-row">${cells}</div>` : '') +
        note(item.notes);
      return content ? `<div class="bill-item">${content}</div>` : '';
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
  const identity = `${logo ? `<img class="restaurant-logo" src="${esc(logo)}" alt="Restaurant logo">` : ''}${profile.showRestaurantName ? `<h1>${esc(issuer.restaurantName || 'Restaurant')}</h1>` : ''}${!kot && profile.showAddress ? paragraph(issuer.address) : ''}${!kot && profile.showPhone ? paragraph(issuer.phone) : ''}${!kot && profile.showGstNumber && issuer.gstNumber ? paragraph(`GSTIN: ${issuer.gstNumber}`) : ''}`;
  const headerContent = `${sample ? '<p class="flag">SAMPLE · NOT AN ORDER</p>' : ''}${reprint ? '<p class="flag">REPRINT</p>' : ''}${heading}${kot && profile.showChangeNotice && removalNotice ? paragraph('REMOVAL NOTICE — DO NOT PREPARE', 'flag') : kot && profile.showChangeNotice && (doc.changeNotice || printItems.some((item) => item.voidedAt || item.changeAction === 'remove')) ? paragraph('UPDATED KOT', 'change-flag') : ''}${status ? paragraph(status, 'flag') : ''}`;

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
  const editReason = doc.removalNotice ? doc.removalReason : doc.changeReason;
  const changeReason =
    kot && profile.showChangeReason && (doc.changeNotice || doc.removalNotice)
      ? paragraph(
          editReason ? `Edit reason: ${editReason}` : '',
          'note change-reason'
        )
      : '';
  const metadataContent = serviceRow + dateRow + staffRow + changeReason;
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
            profile.showCustomerAlternatePhone &&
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
  const itemHeading =
    !kot &&
    profile.showItemHeadings &&
    (profile.showItemNames || profile.showQuantities || profile.showItemPrices)
      ? `<div class="bill-item-row bill-items-heading">${profile.showItemNames ? '<span class="item-name">Item</span>' : ''}${profile.showQuantities ? '<span class="bill-quantity">Qty</span>' : ''}${profile.showItemPrices && profile.showItemRates ? '<span class="bill-rate">Rate</span>' : ''}${profile.showItemPrices ? '<span class="bill-amount">Amount</span>' : ''}</div>`
      : kot &&
          profile.showItemHeadings &&
          (profile.showItemNames || profile.showQuantities)
        ? `<div class="kot-items-heading${!profile.showQuantities ? ' no-quantity' : ''}">${profile.showItemNames ? '<span>Item</span>' : ''}${profile.showQuantities ? '<span class="quantity-heading">Qty.</span>' : ''}</div>`
        : '';
  const totalsContent = !kot
    ? `${profile.showSubtotal ? pair('Subtotal', money(doc.subtotalCents)) : ''}${profile.showDiscount && Number(doc.discountCents) > 0 ? pair(doc.discountType === 'percent' ? `Discount (${Number(doc.discountPercentBps || 0) / 100}%)` : 'Discount', '−' + money(doc.discountCents)) : ''}${profile.showTax ? pair('Tax', money(doc.taxCents)) : ''}${profile.showRoundOff && (doc.roundOffEnabled || doc.roundOffCents) ? pair('Round off', (Number(doc.roundOffCents) > 0 ? '+' : Number(doc.roundOffCents) < 0 ? '−' : '') + money(Math.abs(Number(doc.roundOffCents || 0)))) : ''}${profile.showTotal ? pair('TOTAL', money(doc.totalCents), 'grand-total') : ''}${profile.showCoupon && doc.couponCode ? paragraph(`Coupon: ${doc.couponCode}`) : ''}`
    : '';
  const paymentContent = !kot
    ? `${profile.showPaymentStatus ? paragraph(human(doc.paymentStatus).toUpperCase(), 'payment-status') : ''}${
        profile.showPaymentDetails
          ? (doc.payments || [])
              .filter((p) => !p.voided && !p.voidedAt)
              .map((p) => pair(human(p.method), money(p.amountCents)))
              .join('')
          : ''
      }${profile.showAccountBalance && doc.accountBill ? pair('Collected', money(doc.accountBill.collectedCents)) + pair('Balance due', money(doc.accountBill.outstandingCents)) + paragraph(doc.accountBill.dueOn ? `Due: ${doc.accountBill.dueOn}` : '') : ''}`
    : '';
  const totals = `${totalsContent ? `<section class="totals">${totalsContent}</section>` : ''}${paymentContent ? `<section class="payment">${paymentContent}</section>` : ''}`;
  const paymentDocument = kot
    ? sample
      ? doc
      : kotPaymentBillId(doc) === doc.paymentOrder?.id
        ? doc.paymentOrder
        : null
    : doc;
  const paymentQr =
    profile.showPaymentQr &&
    receiptPaymentQr(paymentDocument, config.paymentQr, { sample });
  const qrPosition = [
    'top-left',
    'top-center',
    'top-right',
    'bottom-left',
    'bottom-center',
    'bottom-right',
  ].includes(profile.qrPosition)
    ? profile.qrPosition
    : 'bottom-center';
  const qrAtTop = qrPosition.startsWith('top-');
  const qrAlignment = qrPosition.split('-')[1];
  // Keep a usable text column on narrow paper; never shrink the QR silently.
  const sideBySide =
    qrAtTop && qrAlignment !== 'center' && width - qrSizeMm >= 22;
  const qrDetails = paymentQr
    ? [
        paymentQr.sample || profile.showQrHeading
          ? paragraph(
              paymentQr.sample
                ? 'SAMPLE — NOT FOR PAYMENT'
                : 'Scan & pay with any UPI app',
              'payment-qr-title'
            )
          : '',
        profile.showQrAmount
          ? paymentQr.sample
            ? paragraph('Preview only · this QR cannot make a payment.')
            : paragraph(
                `${kot ? `Bill #${paymentDocument.number} · ` : ''}Amount due: ${money(paymentQr.amountCents)}`
              )
          : '',
        profile.showQrPayee
          ? paragraph(paymentQr.payeeName, 'payment-qr-recipient')
          : '',
        profile.showQrUpiId ? paragraph(paymentQr.upiId, 'payment-qr-upi') : '',
      ]
        .filter(Boolean)
        .join('')
    : '';
  const qrSection = paymentQr
    ? `<section class="payment-qr qr-${qrAlignment}" aria-label="UPI payment QR"><img class="payment-qr-image" src="${paymentQr.dataUrl}" alt="${paymentQr.sample ? 'Nonpayable sample QR' : 'UPI payment QR'}">${qrDetails ? `<div class="payment-qr-details">${qrDetails}</div>` : ''}</section>`
    : '';
  const headerIdentity =
    paymentQr && qrAtTop
      ? `<div class="header-qr header-qr-${qrAlignment}${sideBySide ? ' beside' : ' stacked'}"><div class="restaurant-identity">${identity}${sideBySide ? headerContent : ''}</div>${qrSection}</div>`
      : identity;
  const header =
    headerIdentity || headerContent
      ? `<header>${headerIdentity}${paymentQr && sideBySide ? '' : headerContent}</header>`
      : '';
  const legacy =
    !kot &&
    !doc.invoiceIssuer &&
    (doc.status === 'completed' ||
      ['paid', 'refunded'].includes(doc.paymentStatus));
  const footer = `${note(doc.notes, 'showOrderNotes')}${profile.showCancellationReason ? paragraph(doc.cancellationReason ? `Cancellation: ${doc.cancellationReason}` : '', 'note') + paragraph(doc.refundReason ? `Refund: ${doc.refundReason}` : '', 'note') : ''}${legacy && profile.showFooter ? paragraph('Legacy bill: current restaurant details are shown.', 'legacy') : ''}${profile.showFooter && profile.footer ? `<footer>${esc(profile.footer)}</footer>` : ''}`;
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
.kot-item.no-quantity,.kot-items-heading.no-quantity{grid-template-columns:minmax(0,1fr)}
.kot-item{padding:0.8mm 0;break-inside:avoid}
.kot-items-heading{padding-top:0.5mm;break-after:avoid}
.quantity-heading,.qty{grid-column:2;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.qty{font-size:${itemSize}px;font-weight:${strongWeight};line-height:1.25}
.item-action{grid-column:1/-1}
.item-name{font-size:${itemSize}px;font-weight:${itemWeight};line-height:1.25;display:block}
.item-description{min-width:0}
.note{font-size:${fontSize}px;font-weight:${noteWeight};margin-top:0.35mm;white-space:pre-wrap}
.item-context{justify-content:flex-start;margin-top:0.35mm}
.item-context .note{margin:0}
.allocation{font-size:${fontSize}px}
.bill-item{padding:0.8mm 0;break-inside:avoid}
.receipt .items{display:grid;grid-template-columns:minmax(0,1fr)${profile.showQuantities ? ' auto' : ''}${profile.showItemPrices && profile.showItemRates ? ' auto' : ''}${profile.showItemPrices ? ' auto' : ''};column-gap:1.2mm;align-items:start}
.receipt .bill-item,.receipt .bill-item-row{display:grid;grid-template-columns:subgrid;grid-column:1/-1}
.receipt .bill-item>.note,.receipt .bill-item>.details-row{grid-column:1/-1}
.bill-item-row .item-name{grid-column:1;min-width:0;overflow-wrap:anywhere}
.bill-quantity,.bill-rate,.bill-amount{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.bill-quantity{grid-column:${profile.showQuantities ? 2 : 1}}
.bill-rate{grid-column:${profile.showQuantities ? 3 : 2}}
.bill-amount{grid-column:${2 + Number(profile.showQuantities) + Number(profile.showItemPrices && profile.showItemRates)}}
.bill-items-heading{padding:0.5mm 0;border-bottom:1px solid #000;break-after:avoid}
.bill-items-heading .item-name{font-weight:${bodyWeight}}
${kot ? '' : priceLayout(printItems, profile, width, fontSize)}
.bill-item+.bill-item,.kot-item+.kot-item{border-top:1px dashed #000}
.totals,.payment{padding:0.65mm 0;border-bottom:2px solid #000}
.payment-qr{text-align:center;padding:1mm 0;border-bottom:2px solid #000;break-inside:avoid}
.payment-qr-title,.payment-qr-recipient{font-weight:${strongWeight}}
.payment-qr-image{display:block;width:${qrSizeMm}mm;height:${qrSizeMm}mm;max-width:100%;object-fit:contain;image-rendering:pixelated;margin:0 auto;background:#fff}
.payment-qr-upi{overflow-wrap:anywhere}
.payment-qr.qr-left{text-align:left}
.payment-qr.qr-right{text-align:right}
.qr-left .payment-qr-image{margin-left:0;margin-right:auto}
.qr-right .payment-qr-image{margin-left:auto;margin-right:0}
.header-qr .payment-qr{border:0;padding:0}
.header-qr.beside{display:grid;grid-template-columns:minmax(0,1fr) ${qrSizeMm}mm;gap:2mm;align-items:start}
.header-qr.beside .restaurant-identity{text-align:left;min-width:0;grid-column:1;grid-row:1}
.header-qr.beside .payment-qr{display:contents}
.header-qr.beside .payment-qr-image{grid-column:2;grid-row:1}
.header-qr.beside .payment-qr-details{grid-column:1/-1;grid-row:2;display:flex;flex-wrap:wrap;justify-content:center;gap:0 2mm;text-align:center}
.payment-qr-details{font-size:${Math.max(12, fontSize - 2)}px;line-height:1.2}
.payment-qr-details>p{max-width:100%;margin:0.2mm 0}
.payment-qr-details .payment-qr-title{flex-basis:100%}
.header-qr-right.beside .document-heading{justify-content:flex-start}
.header-qr-left.beside .document-heading{justify-content:flex-end}
.header-qr-left.beside{grid-template-columns:${qrSizeMm}mm minmax(0,1fr)}
.header-qr-left.beside .payment-qr-image{grid-column:1;grid-row:1}
.header-qr-left.beside .restaurant-identity{grid-column:2;text-align:right}
.header-qr .restaurant-logo{max-width:100%}
.header-qr.stacked .restaurant-identity{margin-bottom:0.6mm}
.header-qr-left.stacked .restaurant-identity{text-align:right}
.header-qr-right.stacked .restaurant-identity{text-align:left}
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
</style></head><body><main id="print-document" class="${kind}" data-paper-width="${paperWidth}">${header}${metadata}${customer}${itemHeading || items ? `<section class="items">${itemHeading}${items}</section>` : ''}${totals}${qrAtTop ? '' : qrSection}${footer}</main></body></html>`;
}
