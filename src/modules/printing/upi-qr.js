import { createHash } from 'node:crypto';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import { paymentQrSchema } from './print-config.js';

export const PAYMENT_QR_PREVIEW =
  'Tavomint payment QR preview only - no payment';
const QUIET_MODULES = 4;
const PIXELS_PER_MODULE = 6;

// KOT numbers and historical order ownership are not payment references.
// Only one unambiguous current bill allocation may supply a kitchen QR.
export function kotPaymentBillId(document) {
  if (!document || document.removalNotice) return null;
  const items = document.changeNotice ? document.changeItems : document.items;
  if (!Array.isArray(items)) return null;
  const live = items.filter(
    (item) =>
      !item.voidedAt &&
      item.changeAction !== 'remove' &&
      !['cancelled', 'merged'].includes(item.billStatus)
  );
  if (!live.length || live.some((item) => !item.billId)) return null;
  const ids = [...new Set(live.map((item) => item.billId))];
  return ids.length === 1 ? ids[0] : null;
}

// A printed request is informational. Only the normal authenticated payment or
// account-receipt workflows can confirm a payment and update the bill.
export function receiptAmountDue(document) {
  if (
    !document ||
    document.paymentStatus !== 'unpaid' ||
    !['open', 'preparing', 'ready', 'completed'].includes(document.status) ||
    !Number.isSafeInteger(document.totalCents) ||
    document.totalCents <= 0
  )
    return 0;
  if (document.accountBill) {
    const account = document.accountBill;
    return account.status === 'open' &&
      Number.isSafeInteger(account.outstandingCents) &&
      account.outstandingCents > 0 &&
      account.outstandingCents <= document.totalCents
      ? account.outstandingCents
      : 0;
  }
  let collected = 0;
  if (document.payments != null && !Array.isArray(document.payments)) return 0;
  for (const payment of document.payments || []) {
    if (!payment || typeof payment !== 'object') return 0;
    if (payment.voided || payment.voidedAt) continue;
    if (!Number.isSafeInteger(payment.amountCents) || payment.amountCents < 0)
      return 0;
    collected += payment.amountCents;
    if (!Number.isSafeInteger(collected) || collected >= document.totalCents)
      return 0;
  }
  return document.totalCents - collected;
}

function paymentUri(document, payment, amountCents) {
  const number = String(document.number ?? '');
  if (!/^[1-9]\d{0,19}$/.test(number)) return null;
  // Keep reprints stable, while a changed outstanding amount gets a distinct
  // reference. No customer contact information is placed in the UPI payload.
  const reference =
    'TAV' +
    createHash('sha256')
      .update(`${document.id || number}:${amountCents}`)
      .digest('hex')
      .slice(0, 32);
  const fields = {
    pa: payment.upiId,
    pn: payment.payeeName,
    tr: reference,
    tn: `Bill ${number}`,
    am: `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, '0')}`,
    cu: 'INR',
  };
  return (
    'upi://pay?' +
    Object.entries(fields)
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join('&')
  );
}

// Build an opaque, bounded black-and-white PNG synchronously so browser and
// queued-agent rendering continue to use exactly the same document function.
export function qrPngDataUrl(payload) {
  if (typeof payload !== 'string' || !payload || payload.length > 2000)
    throw new Error('Payment QR content is outside the supported size.');
  const { modules } = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const size = (modules.size + QUIET_MODULES * 2) * PIXELS_PER_MODULE;
  const png = new PNG({ width: size, height: size });
  png.data.fill(255);
  for (let row = 0; row < modules.size; row++) {
    for (let col = 0; col < modules.size; col++) {
      if (!modules.get(row, col)) continue;
      for (let y = 0; y < PIXELS_PER_MODULE; y++) {
        for (let x = 0; x < PIXELS_PER_MODULE; x++) {
          const offset =
            ((row + QUIET_MODULES) * PIXELS_PER_MODULE + y) * size * 4 +
            ((col + QUIET_MODULES) * PIXELS_PER_MODULE + x) * 4;
          png.data[offset] = png.data[offset + 1] = png.data[offset + 2] = 0;
        }
      }
    }
  }
  return `data:image/png;base64,${PNG.sync.write(png, { colorType: 0 }).toString('base64')}`;
}

export function receiptPaymentQr(document, value, { sample = false } = {}) {
  const parsed = paymentQrSchema.safeParse(value);
  if (!parsed.success || !parsed.data.enabled) return null;
  const payment = parsed.data;
  const amountCents = receiptAmountDue(document);
  if (!sample && !amountCents) return null;
  const payload = sample
    ? PAYMENT_QR_PREVIEW
    : paymentUri(document, payment, amountCents);
  if (!payload) return null;
  return {
    ...payment,
    sample,
    amountCents: sample ? null : amountCents,
    payload,
    dataUrl: qrPngDataUrl(payload),
  };
}
