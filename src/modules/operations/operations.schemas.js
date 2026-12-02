import { z } from 'zod';
import { phoneSchema, optionalEmailSchema } from '../../shared/validation.js';
export const uuid = z.uuid();
const name = z.string().trim().min(1).max(120);
const note = z.string().trim().max(1000).default('');
const quantity = z
  .number()
  .positive()
  .max(10000000)
  .refine(
    (value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6,
    'Use at most three decimal places.'
  );
const money = z.number().int().min(0).max(10000000);
const dateTime = z
  .string()
  .datetime({ offset: true })
  .refine((value) => !value.startsWith('0000-'), 'Choose a valid year.');
export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (value) =>
      !value.startsWith('0000-') &&
      !Number.isNaN(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value,
    'Choose a valid date.'
  );
export const reasonSchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .strict();
export const reservationStates = z.enum([
  'booked',
  'seated',
  'completed',
  'cancelled',
  'no_show',
]);
export const operationsSchemas = {
  reservation: z
    .object({
      guestName: name,
      phone: phoneSchema.default(''),
      customerId: uuid.nullish(),
      tableId: uuid.nullish(),
      partySize: z.number().int().min(1).max(100),
      startAt: dateTime,
      durationMinutes: z.number().int().min(15).max(480).default(90),
      notes: note,
      status: reservationStates.default('booked'),
    })
    .strict(),
  supplier: z
    .object({
      name,
      contactName: z.string().trim().max(120).default(''),
      phone: phoneSchema.default(''),
      email: optionalEmailSchema.default(''),
      address: note,
      notes: note,
      active: z.boolean().default(true),
    })
    .strict(),
  purchase: z
    .object({
      supplierId: uuid,
      notes: note,
      items: z
        .array(
          z
            .object({ inventoryId: uuid, quantity, unitCostCents: money })
            .strict()
        )
        .min(1)
        .max(100),
    })
    .strict(),
  purchaseReturn: z
    .object({
      reason: z.string().trim().min(3).max(500),
      idempotencyKey: uuid,
      items: z
        .array(z.object({ purchaseOrderItemId: uuid, quantity }).strict())
        .min(1)
        .max(100),
    })
    .strict(),
  expense: z
    .object({
      incurredOn: day,
      category: name,
      description: note,
      payee: z.string().trim().max(120).default(''),
      method: z.enum(['cash', 'card', 'upi', 'bank']),
      amountCents: z.number().int().positive().max(2147483647),
      idempotencyKey: uuid,
    })
    .strict(),
  coupon: z
    .object({
      code: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9_-]{2,32}$/),
      kind: z.enum(['fixed', 'percent']),
      value: z.number().int().positive().max(10000000),
      minSubtotalCents: money.default(0),
      maxDiscountCents: money.positive().nullish(),
      startsAt: dateTime.nullish(),
      expiresAt: dateTime.nullish(),
      usageLimit: z.number().int().positive().max(10000000).nullish(),
      active: z.boolean().default(true),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.kind === 'percent' && value.value > 10000)
        ctx.addIssue({
          code: 'custom',
          message: 'Percentage cannot exceed 100%.',
          path: ['value'],
        });
      if (
        value.startsAt &&
        value.expiresAt &&
        new Date(value.expiresAt) <= new Date(value.startsAt)
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Expiry must be after the start.',
          path: ['expiresAt'],
        });
    }),
};
