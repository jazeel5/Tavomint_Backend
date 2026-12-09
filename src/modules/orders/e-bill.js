import { renderPrintDocument } from '../printing/print-document.js';

export const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]
  );
const money = (value) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(
    Number(value) / 100
  );
export function renderEBill(order, settings, printConfig) {
  if (printConfig)
    return renderPrintDocument({
      kind: 'receipt',
      document: order,
      settings,
      config: printConfig,
    });
  const esc = escapeHtml;
  const discountLabel =
    order.discountType === 'percent'
      ? `Discount (${Number(order.discountPercentBps || 0) / 100}%)`
      : 'Discount';
  const roundOff =
    order.roundOffEnabled || order.roundOffCents
      ? `<div><span>Round off</span><span>${Number(order.roundOffCents) > 0 ? '+' : Number(order.roundOffCents) < 0 ? '−' : ''}${money(Math.abs(Number(order.roundOffCents || 0)))}</span></div>`
      : '';
  const issuer = order.invoiceIssuer || settings;
  const legacyIssuer =
    !order.invoiceIssuer &&
    (order.status === 'completed' ||
      ['paid', 'refunded'].includes(order.paymentStatus));
  const rows = order.items
    .map(
      (item) =>
        `<tr><td>${esc(item.name)}${item.notes ? `<small>${esc(item.notes)}</small>` : ''}</td><td>${item.quantity}</td><td>${money(item.unitPriceCents)}</td><td>${money(item.totalCents)}</td></tr>`
    )
    .join('');
  const payments = order.payments
    .map(
      (p) => `<p>${esc(p.method.toUpperCase())}: ${money(p.amountCents)}</p>`
    )
    .join('');
  const account = order.accountBill
    ? `<p><strong>Customer account · ${esc(order.accountBill.status)}</strong></p><p>Collected: ${money(order.accountBill.collectedCents)} · Outstanding: ${money(order.accountBill.outstandingCents)}</p>${order.accountBill.dueOn ? `<p>Due: ${esc(order.accountBill.dueOn)}</p>` : ''}`
    : '';
  const issued = new Date(
    order.invoiceIssuedAt || order.createdAt
  ).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bill ${order.number} · ${esc(issuer.restaurantName)}</title><style>body{font:14px system-ui,sans-serif;color:#1f2937;background:#f5f5f2;margin:0;padding:32px}main{max-width:720px;margin:auto;background:white;padding:36px;border:1px solid #ddd;border-radius:12px}h1{margin:0 0 8px;font-size:28px}p{margin:5px 0;white-space:pre-wrap}small{display:block;color:#666;margin-top:4px}header{border-bottom:2px solid #222;padding-bottom:18px}.meta{display:flex;justify-content:space-between;gap:20px;margin:20px 0}table{width:100%;border-collapse:collapse;margin:24px 0}th,td{text-align:right;padding:12px 8px;border-bottom:1px solid #ddd}th:first-child,td:first-child{text-align:left}.totals{margin-left:auto;width:280px}.totals div{display:flex;justify-content:space-between;padding:6px 0}.total{font-size:20px;font-weight:700;border-top:2px solid #222}.status{text-transform:uppercase;font-weight:700}.hint{color:#666;font-size:12px;margin-top:24px}footer{margin-top:28px;border-top:1px solid #ddd;padding-top:16px}@media print{body{background:white;padding:0}main{border:0;border-radius:0;max-width:none;padding:16px}.hint{display:none}}@media(max-width:560px){body{padding:8px}main{padding:18px}.meta{display:block}.totals{width:100%}th,td{padding:8px 4px}}</style></head><body><main><header><h1>${esc(issuer.restaurantName)}</h1><p>${esc(issuer.address)}</p><p>${esc(issuer.phone)}</p>${issuer.gstNumber ? `<p>GSTIN: ${esc(issuer.gstNumber)}</p>` : ''}</header><div class="meta"><div><strong>Bill #${order.number}</strong><p>${esc(issued)} IST</p><p>${esc(order.tableName || order.type.replaceAll('_', ' '))}</p></div><div><p class="status">${esc(order.paymentStatus)}</p>${order.customerName ? `<p>${esc(order.customerName)}</p><p>${esc(order.customerPhone)}</p>${order.customerAlternatePhone ? `<p>Second phone: ${esc(order.customerAlternatePhone)}</p>` : ''}<p>${esc(order.customerEmail)}</p><p>${esc(order.customerAddress)}</p>` : ''}</div></div><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table><section class="totals"><div><span>Subtotal</span><span>${money(order.subtotalCents)}</span></div><div><span>${esc(discountLabel)}</span><span>−${money(order.discountCents)}</span></div><div><span>Tax</span><span>${money(order.taxCents)}</span></div>${roundOff}<div class="total"><span>Total</span><span>${money(order.totalCents)}</span></div></section>${order.couponCode ? `<p>Coupon: ${esc(order.couponCode)}</p>` : ''}${order.notes ? `<p>Order note: ${esc(order.notes)}</p>` : ''}${order.cancellationReason ? `<p>Cancelled: ${esc(order.cancellationReason)}</p>` : ''}${order.refundReason ? `<p>Refund reason: ${esc(order.refundReason)}</p>` : ''}<footer>${legacyIssuer ? '<p>Legacy bill: issuer details were not saved. Current restaurant details are shown.</p>' : ''}${account}${payments}<p>Thank you for dining with us.</p><p class="hint">Private restaurant bill · Use your browser’s Print command to print or save a PDF. Payment records confirm manual staff entries.</p></footer></main></body></html>`;
}
