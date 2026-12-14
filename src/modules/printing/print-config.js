import { z } from 'zod';

// The browser normalizes uploads to PNG before submission; never accept an SVG,
// arbitrary URL or unbounded image decoded by the restaurant printing agent.
export function validLogo(value) {
  if (value === null) return true;
  if (
    typeof value !== 'string' ||
    value.length > 140000 ||
    !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    return false;
  const encoded = value.slice('data:image/png;base64,'.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.length < 45 ||
    bytes.length > 100 * 1024 ||
    bytes.toString('base64') !== encoded
  )
    return false;
  if (
    !bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
    return false;
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20);
  if (!width || !height || width > 1024 || height > 1024) return false;
  // Require complete bounded chunks, IDAT, and a terminal IEND. Image decoding is
  // additionally isolated by the agent's network-disabled browser.
  let offset = 8,
    imageData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset),
      type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + length + 12 > bytes.length) return false;
    if (type === 'IDAT') imageData = true;
    if (type === 'IEND')
      return length === 0 && imageData && offset + 12 === bytes.length;
    offset += length + 12;
  }
  return false;
}

// Preserve each switch's actual default when older clients omit new controls.
export const printVisibilityDefaults = Object.freeze({
  showRestaurantName: true,
  showDocumentNumber: true,
  showServiceType: true,
  showTable: true,
  showOrderNumber: true,
  showDate: true,
  showTime: true,
  showCustomerName: true,
  showCustomerPhone: true,
  showCustomerAddress: true,
  showCustomerEmail: true,
  showKitchen: true,
  showChangeNotice: true,
  showChangeReason: true,
  showItemChangeLabels: true,
  showCancellationReason: true,
  showPreviousKot: true,
  showBillReference: true,
  showRemovedLabel: false,
  showAddedLabel: true,
  showPrepareLabel: true,
  showItemHeadings: true,
  showItemNames: true,
  showQuantities: true,
  showItemPrices: true,
  showItemRates: false,
  showSubtotal: true,
  showDiscount: true,
  showTax: true,
  showRoundOff: true,
  showTotal: true,
  showCoupon: true,
  showPaymentStatus: true,
  showPaymentDetails: true,
  showAccountBalance: true,
  showGstNumber: true,
  showOrderNotes: true,
  showItemNotes: true,
  showCustomerAlternatePhone: true,
  showFooter: true,
  showQrHeading: true,
  showQrAmount: true,
  showQrPayee: true,
  showQrUpiId: true,
});
const visibilityFields = Object.fromEntries(
  Object.entries(printVisibilityDefaults).map(([key, value]) => [
    key,
    z.boolean().default(value),
  ])
);

const profile = z
  .object({
    paperWidth: z.union([z.literal(80), z.literal(58)]),
    fontSize: z.union([z.literal(12), z.literal(14), z.literal(16)]),
    // Older saved settings and clients used bold text without a separate switch.
    boldText: z.boolean().default(true),
    itemBoldText: z.boolean().optional(),
    qrPosition: z
      .enum([
        'top-left',
        'top-center',
        'top-right',
        'bottom-left',
        'bottom-center',
        'bottom-right',
      ])
      .default('bottom-center'),
    qrSizeMm: z.number().int().min(25).max(50).default(30),
    showLogo: z.boolean(),
    showStaff: z.boolean(),
    showCustomer: z.boolean(),
    showNotes: z.boolean(),
    ...visibilityFields,
    footer: z.string().trim().max(300),
  })
  .strict();
export const defaultPaymentQr = {
  enabled: false,
  upiId: '',
  payeeName: '',
};
export const paymentQrSchema = z
  .object({
    enabled: z.boolean(),
    upiId: z
      .string()
      .trim()
      .max(100)
      .refine(
        (value) =>
          !value || /^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9.-]*$/i.test(value),
        'Enter a UPI ID such as yourbusiness@bank, without spaces or a payment link.'
      ),
    payeeName: z
      .string()
      .trim()
      .max(100)
      .refine(
        (value) => value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value),
        'Payee name must be a single line without control characters.'
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.enabled) return;
    for (const [key, message] of [
      ['upiId', 'Enter your real UPI ID before enabling payment QR.'],
      ['payeeName', 'Enter the receiving account or business name.'],
    ]) {
      if (!value[key]) ctx.addIssue({ code: 'custom', path: [key], message });
    }
  });
export const printConfigSchema = z
  .object({
    logoDataUrl: z
      .string()
      .nullable()
      .refine(
        validLogo,
        'Upload a PNG logo no larger than 100 KB and 1024 × 1024 pixels.'
      ),
    autoPrintKot: z.boolean(),
    paymentQr: paymentQrSchema.default(defaultPaymentQr),
    kot: profile.extend({
      showComplimentary: z.boolean().default(true),
      showPaymentQr: z.boolean().default(false),
      itemBoldText: z.boolean().default(true),
    }),
    receipt: profile
      .extend({
        showComplimentary: z.boolean().default(false),
        showAddress: z.boolean(),
        showPhone: z.boolean(),
        showPaymentQr: z.boolean().default(true),
      })
      .strict()
      .transform((value) => ({
        ...value,
        itemBoldText: value.itemBoldText ?? value.boldText,
      })),
  })
  .strict();

// Full-profile writes from older clients must not clear payment routing or
// switches they cannot display. Call under the settings lock with raw input,
// before schema defaults have erased the distinction between absent and true.
export function mergePrintConfigUpdate(input, stored) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return printConfigSchema.parse(input);
  const mergeProfile = (incoming, previous, kind) => {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
      return incoming;
    const defaults = {
      ...printVisibilityDefaults,
      showComplimentary: kind === 'kot',
      boldText: true,
      showPaymentQr: kind === 'receipt',
      qrSizeMm: 30,
      qrPosition: 'bottom-center',
      itemBoldText:
        kind === 'kot'
          ? true
          : (previous?.boldText ?? incoming.boldText ?? true),
    };
    const preserved = Object.fromEntries(
      Object.entries(defaults)
        .filter(([key]) => !Object.hasOwn(incoming, key))
        .map(([key, fallback]) => [key, previous?.[key] ?? fallback])
    );
    return { ...preserved, ...incoming };
  };
  return printConfigSchema.parse({
    ...input,
    kot: mergeProfile(input.kot, stored?.kot, 'kot'),
    receipt: mergeProfile(input.receipt, stored?.receipt, 'receipt'),
    paymentQr: Object.hasOwn(input, 'paymentQr')
      ? input.paymentQr
      : (stored?.paymentQr ?? defaultPaymentQr),
  });
}
export const defaultPrintConfig = printConfigSchema.parse({
  logoDataUrl: null,
  autoPrintKot: false,
  kot: {
    paperWidth: 80,
    fontSize: 14,
    showLogo: true,
    showStaff: true,
    showCustomer: false,
    showNotes: true,
    footer: '',
  },
  receipt: {
    paperWidth: 80,
    fontSize: 14,
    showLogo: true,
    showStaff: true,
    showCustomer: true,
    showNotes: true,
    showAddress: true,
    showPhone: true,
    footer: 'Thank you for dining with us.',
  },
});

// Older installations saved an 18 px profile. Adapt it only when reading
// settings; new writes and previews must use one of the supported sizes.
// Queued jobs retain their immutable HTML and are never rewritten here.
export function parseStoredPrintConfig(
  value,
  { neverConfigured = false } = {}
) {
  // Migration 014 seeded 18/16 px. A fresh installation (or an untouched
  // installation upgraded from it) should now start with Standard 14 px.
  // Preserve administrators' explicitly saved 14/16 px choices.
  const originalDefaults =
    neverConfigured &&
    value?.kot?.fontSize === 18 &&
    value?.receipt?.fontSize === 16;
  const normalizeProfile = (profile) => ({
    ...profile,
    fontSize: originalDefaults
      ? 14
      : profile?.fontSize === 18
        ? 16
        : profile?.fontSize,
  });
  return printConfigSchema.parse({
    ...value,
    kot: normalizeProfile(value?.kot),
    receipt: normalizeProfile(value?.receipt),
  });
}
