import { z } from 'zod';
export const id = z.uuid({ error: 'Choose a valid record.' });
const name = z
  .string()
  .trim()
  .min(1, 'Enter a name.')
  .max(120, 'Use at most 120 characters.');
const text = z.string().trim().max(1000);
const cents = z.number().int().min(0).max(10000000);
const quantity = z
  .number()
  .min(0)
  .max(10000000)
  .refine(
    (v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6,
    'Use at most three decimal places.'
  );
export const recipeSchema = z
  .array(
    z
      .object({ inventoryId: id, quantity: quantity.refine((v) => v > 0) })
      .strict()
  )
  .max(50)
  .refine(
    (v) => new Set(v.map((r) => r.inventoryId)).size === v.length,
    'An ingredient can appear only once in a recipe.'
  );
export const servicePricesSchema = z
  .object({
    dine_in: cents.optional(),
    takeaway: cents.optional(),
    delivery: cents.optional(),
  })
  .strict();
const menuCode = z
  .string()
  .trim()
  .max(24, 'Use at most 24 characters for the menu code.')
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
    message: 'Use a single line for the menu code.',
  })
  .transform((value) => value || null)
  .nullable();
const mealChoice = z
  .object({ id, menuItemId: id, variantId: id.nullable() })
  .strict();
const mealGroup = z
  .object({
    count: z.number().int().min(1).max(10),
    choices: z
      .array(mealChoice)
      .min(1)
      .max(60)
      .refine(
        (v) =>
          new Set(v.map((c) => c.id)).size === v.length &&
          new Set(v.map((c) => c.menuItemId + ':' + (c.variantId || '')))
            .size === v.length,
        'Choose each dish and size only once.'
      ),
  })
  .strict();
export const mealOptionsSchema = z
  .object({
    combo: mealGroup.nullable(),
    complimentary: mealGroup.extend({ required: z.boolean() }).nullable(),
  })
  .strict();
export const mealSelectionsSchema = z
  .array(
    z
      .object({
        choiceId: id,
        quantity: z.number().int().min(1).max(10),
      })
      .strict()
  )
  .max(60)
  .default([])
  .refine(
    (v) => new Set(v.map((c) => c.choiceId)).size === v.length,
    'Choose each dish only once and adjust its quantity.'
  )
  .transform((v) =>
    [...v].sort((a, b) => a.choiceId.localeCompare(b.choiceId))
  );
export const menuOptionsSchema = z
  .object({
    mealOptions: mealOptionsSchema.optional(),
    shortCode: menuCode,
    servicePrices: servicePricesSchema,
    variants: z
      .array(
        z
          .object({
            id: id.optional(),
            name,
            priceCents: cents,
            available: z.boolean(),
            servicePrices: servicePricesSchema.default({}),
            recipe: recipeSchema.nullable().default(null),
          })
          .strict()
      )
      .max(30),
    addOns: z
      .array(
        z
          .object({
            id: id.optional(),
            name,
            priceCents: cents,
            available: z.boolean(),
            recipe: recipeSchema.default([]),
          })
          .strict()
      )
      .max(30),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mealOptions?.combo && (v.variants.length || v.addOns.length))
      ctx.addIssue({
        code: 'custom',
        message:
          'Set combo sizes on its eligible dishes; a combo cannot have separate variants or paid extras.',
      });
    for (const key of ['variants', 'addOns']) {
      const options = v[key];
      if (
        new Set(options.map((o) => o.name.toLowerCase())).size !==
        options.length
      )
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'Option names must be unique.',
        });
    }
    const ids = [...v.variants, ...v.addOns].map((o) => o.id).filter(Boolean);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Each option ID may occur only once.',
      });
  });
const existingPassword = z
  .string()
  .min(1)
  .max(72)
  .refine(
    (v) => Buffer.byteLength(v, 'utf8') <= 72,
    'Password must use at most 72 UTF-8 bytes.'
  );
const password = existingPassword.refine(
  (v) => v.trim().length >= 12,
  'Password must contain at least 12 characters, excluding surrounding spaces.'
);
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(200, 'Use at most 200 characters for an email address.')
  .email('Enter a valid email address.');
export const optionalEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(200, 'Use at most 200 characters for an email address.')
  .refine(
    (value) => value === '' || email.safeParse(value).success,
    'Enter a valid email address or leave it blank.'
  );
export const phoneSchema = z
  .string()
  .trim()
  .max(30, 'Use at most 30 characters for a phone number.')
  .refine((value) => {
    if (!value) return true;
    const digits = value.replace(/\D/g, '');
    return (
      /^\+?[\d ().-]+$/.test(value) && digits.length >= 7 && digits.length <= 15
    );
  }, 'Enter a phone number with 7–15 digits, or leave it blank.');
export const optionalContactSchema = z
  .string()
  .trim()
  .max(200, 'Use at most 200 characters for an optional contact.')
  .refine(
    (value) =>
      value === '' ||
      email.safeParse(value).success ||
      phoneSchema.safeParse(value).success,
    'Enter a valid email address or phone number, or leave it blank.'
  )
  .transform((value) => (value.includes('@') ? value.toLowerCase() : value));
const couponCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^[A-Z0-9_-]{2,32}$/,
    'Use 2–32 letters, numbers, underscores or hyphens.'
  );
const revision = z.number().int().min(1).max(2147483647);
const discountPercent = z.number().int().min(0).max(10000);
const manualDiscountFields = {
  discountType: z.enum(['amount', 'percent']).default('amount'),
  discountPercentBps: discountPercent.default(0),
  discountCents: cents.default(0),
};
function validateManualDiscount(value, ctx) {
  if (
    value.discountType === 'percent'
      ? value.discountCents !== 0
      : value.discountPercentBps !== 0
  )
    ctx.addIssue({
      code: 'custom',
      path: ['discountCents'],
      message: 'Provide either a discount amount or a percentage.',
    });
  if (
    value.couponCode &&
    (value.discountCents > 0 || value.discountType === 'percent')
  )
    ctx.addIssue({
      code: 'custom',
      path: ['discountCents'],
      message: 'Use either a coupon or a manual discount.',
    });
}
export const schemas = {
  login: z
    .object({
      email,
      password: existingPassword,
      rememberMe: z.boolean().default(false),
      companySlug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z][a-z0-9-]{1,39}$/)
        .optional(),
    })
    .strict(),
  password: z
    .object({ currentPassword: existingPassword, newPassword: password })
    .strict()
    .refine((value) => value.newPassword !== value.currentPassword, {
      path: ['newPassword'],
      message: 'Choose a different password from your current password.',
    }),
  category: z
    .object({ name, color: z.string().regex(/^#[0-9a-fA-F]{6}$/) })
    .strict(),
  menu: z
    .object({
      categoryId: id,
      kitchenId: id.optional(),
      name,
      shortCode: menuCode.optional(),
      description: text.default(''),
      priceCents: cents,
      isVeg: z.boolean(),
      available: z.boolean(),
      emoji: z.string().trim().min(1, 'Choose an item icon.').max(24),
      recipe: recipeSchema.default([]),
    })
    .strict(),
  availability: z.object({ available: z.boolean() }).strict(),
  table: z
    .object({
      name,
      area: name,
      seats: z.number().int().min(1).max(100),
      assignedTo: id.nullish(),
    })
    .strict(),
  customer: z
    .object({
      name,
      phone: phoneSchema.default(''),
      email: optionalEmailSchema.optional(),
      alternatePhone: phoneSchema.optional(),
      optionalContact: optionalContactSchema.optional(),
      address: text.optional(),
      notes: text.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (
        Object.hasOwn(value, 'optionalContact') &&
        (Object.hasOwn(value, 'email') ||
          Object.hasOwn(value, 'alternatePhone'))
      )
        ctx.addIssue({
          code: 'custom',
          path: ['optionalContact'],
          message:
            'Use the optional contact field or separate contact fields, not both.',
        });
    }),
  inventory: z
    .object({
      name,
      unit: z.string().trim().min(1).max(24),
      quantity,
      lowStockThreshold: quantity,
      costCents: cents,
    })
    .strict(),
  inventoryUpdate: z
    .object({
      name,
      unit: z.string().trim().min(1).max(24),
      lowStockThreshold: quantity,
      costCents: cents,
    })
    .strict(),
  adjustment: z
    .object({
      quantity: z
        .number()
        .min(-10000000)
        .max(10000000)
        .refine(
          (v) => v !== 0 && Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6,
          'Use a nonzero quantity with at most three decimals.'
        ),
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
  settings: z
    .object({
      restaurantName: name,
      address: text,
      phone: phoneSchema,
      gstNumber: z
        .string()
        .trim()
        .toUpperCase()
        .regex(
          /^(?:[A-Z0-9]{15})?$/,
          'Enter a 15-character GST number or leave it blank.'
        ),
      currency: z.literal('INR'),
      taxRateBps: z.number().int().min(0).max(10000),
      roundOffEnabled: z.boolean().optional(),
    })
    .strict(),
  status: z.object({ status: z.enum(['preparing', 'ready']) }).strict(),
  payments: z
    .object({
      payments: z
        .array(
          z
            .object({
              method: z.enum(['cash', 'card', 'upi', 'bank']),
              amountCents: z.number().int().min(0).max(2147483647),
            })
            .strict()
        )
        .min(1)
        .max(10),
    })
    .strict(),
  reason: z.object({ reason: z.string().trim().min(3).max(500) }).strict(),
  transfer: z.object({ tableId: id }).strict(),
  staff: z
    .object({
      name,
      email,
      password,
      role: z.string().trim().min(1).max(80),
    })
    .strict(),
  staffUpdate: z
    .object({
      name,
      role: z.string().trim().min(1).max(80),
      active: z.boolean(),
    })
    .strict(),
};
const items = z
  .array(
    z
      .object({
        menuItemId: id,
        comboChoices: mealSelectionsSchema,
        complimentaryChoices: mealSelectionsSchema,
        variantId: id.nullish(),
        addOnIds: z
          .array(id)
          .max(30)
          .default([])
          .refine(
            (v) => new Set(v).size === v.length,
            'Select each add-on only once.'
          )
          .transform((v) => [...v].sort()),
        quantity: z.number().int().min(1).max(99),
        notes: text.default(''),
      })
      .strict()
  )
  .min(1)
  .max(100);
schemas.order = z
  .object({
    type: z.enum(['dine_in', 'takeaway', 'delivery']),
    tableId: id.nullish(),
    customerId: id.nullish(),
    assignedTo: id.nullish(),
    couponCode: couponCode.optional(),
    notes: text.default(''),
    ...manualDiscountFields,
    items,
    idempotencyKey: id,
  })
  .strict()
  .superRefine((v, ctx) => {
    validateManualDiscount(v, ctx);
    if (v.type === 'dine_in' && !v.tableId)
      ctx.addIssue({
        code: 'custom',
        message: 'Choose a table for dine-in.',
        path: ['tableId'],
      });
    if (v.type !== 'dine_in' && v.tableId)
      ctx.addIssue({
        code: 'custom',
        message: 'Only dine-in orders can use a table.',
        path: ['tableId'],
      });
  });
schemas.append = z.object({ items, idempotencyKey: id.optional() }).strict();
schemas.amendItems = z
  .object({
    idempotencyKey: id,
    expectedUpdatedAt: z.iso.datetime({ offset: true }),
    additions: z.array(items.element).max(100).default([]),
    removals: z
      .array(z.object({ itemId: id, restoreStock: z.boolean() }).strict())
      .max(500)
      .default([]),
    reason: z.string().trim().max(500).default(''),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.additions.length && !value.removals.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Add or remove at least one item.',
      });
    if (value.removals.length && value.reason.length < 3)
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'Explain the removal using at least 3 characters.',
      });
    if (
      new Set(value.removals.map((line) => line.itemId)).size !==
      value.removals.length
    )
      ctx.addIssue({
        code: 'custom',
        path: ['removals'],
        message: 'Select each line for removal only once.',
      });
  });
const draftFields = {
  label: z.string().trim().max(120).default(''),
  type: z.enum(['dine_in', 'takeaway', 'delivery']),
  tableId: id.nullish(),
  customerId: id.nullish(),
  assignedTo: id.nullish(),
  couponCode: couponCode.optional(),
  notes: text.default(''),
  ...manualDiscountFields,
  items: z.array(items.element).max(100),
};
function validateDraftChoices(value, ctx) {
  validateManualDiscount(value, ctx);
  if (value.type !== 'dine_in' && value.tableId)
    ctx.addIssue({
      code: 'custom',
      message: 'Only dine-in orders can use a table.',
      path: ['tableId'],
    });
}
schemas.draft = z
  .object({ ...draftFields, idempotencyKey: id })
  .strict()
  .superRefine(validateDraftChoices);
schemas.draftUpdate = z
  .object({ ...draftFields, revision })
  .strict()
  .superRefine(validateDraftChoices);
schemas.revision = z.object({ revision }).strict();
schemas.metadata = z
  .object({
    customerId: id.nullish(),
    assignedTo: id.nullish(),
    notes: text.optional(),
  })
  .strict()
  .refine(
    (v) => Object.keys(v).length > 0,
    'Provide at least one field to update.'
  );
schemas.discount = z
  .object({
    ...manualDiscountFields,
    discountCents: cents.optional(),
    discountPercentBps: discountPercent.optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()
  .superRefine((value, ctx) => {
    const field =
      value.discountType === 'percent' ? 'discountPercentBps' : 'discountCents';
    if (value[field] === undefined)
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: 'Enter a discount value, or zero to remove it.',
      });
    validateManualDiscount(
      {
        ...value,
        discountCents: value.discountCents ?? 0,
        discountPercentBps: value.discountPercentBps ?? 0,
      },
      ctx
    );
  })
  .transform((value) => ({
    ...value,
    discountCents: value.discountCents ?? 0,
    discountPercentBps: value.discountPercentBps ?? 0,
  }));
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !v.startsWith('0000-') &&
      !Number.isNaN(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
    'Use a valid calendar date.'
  );
schemas.history = z
  .object({
    page: z
      .union([z.number(), z.string().regex(/^[1-9]\d*$/)])
      .pipe(z.coerce.number().int().min(1).max(10000000))
      .default(1),
    pageSize: z
      .union([z.number(), z.string().regex(/^[1-9]\d*$/)])
      .pipe(z.coerce.number().int().min(1).max(100))
      .default(20),
    search: z.string().trim().max(200).optional(),
    from: day.optional(),
    to: day.optional(),
    type: z.enum(['dine_in', 'takeaway', 'delivery']).optional(),
    paymentStatus: z.enum(['unpaid', 'paid', 'refunded']).optional(),
    status: z
      .enum([
        'all',
        'active',
        'open',
        'preparing',
        'ready',
        'completed',
        'cancelled',
        'merged',
      ])
      .optional(),
    assignedTo: z.union([id, z.literal('unassigned')]).optional(),
  })
  .strict()
  .refine(
    (v) => !v.from || !v.to || v.from <= v.to,
    'Start date must not be after end date.'
  );
export function parse(schema, body) {
  return schema.parse(body);
}

schemas.splitBill = z
  .object({
    itemIds: z
      .array(id)
      .min(1)
      .max(499)
      .refine(
        (values) => new Set(values).size === values.length,
        'Select each item only once.'
      ),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: id,
  })
  .strict();
schemas.mergeBills = z
  .object({
    sourceOrderIds: z
      .array(id)
      .min(1)
      .max(20)
      .refine(
        (values) => new Set(values).size === values.length,
        'Select each bill only once.'
      ),
    reason: z.string().trim().min(3).max(500),
    idempotencyKey: id,
  })
  .strict();
