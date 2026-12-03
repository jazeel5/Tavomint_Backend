import { z } from 'zod';
import { pool } from '../../db/pool.js';

export const printerKeySchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_-]{0,39}$/,
    'Use 1–40 lowercase letters, numbers, hyphens or underscores, starting with a letter.'
  );
const kitchenName = z.string().trim().min(1, 'Enter a kitchen name.').max(120);
export const createKitchenSchema = z
  .object({
    name: kitchenName,
    printerKey: printerKeySchema.refine(
      (key) => key !== 'receipt',
      'The receipt printer key is reserved for bills.'
    ),
  })
  .strict();
export const updateKitchenSchema = z
  .object({ name: kitchenName, active: z.boolean() })
  .strict();
export const claimPrinterKeysSchema = z
  .array(printerKeySchema)
  .min(1)
  .max(50)
  .refine(
    (keys) => new Set(keys).size === keys.length,
    'Printer keys must be unique.'
  )
  .default(['kot', 'receipt']);
export const kitchenColumns =
  'id,name,printer_key AS "printerKey",active,is_default AS "isDefault"';
export async function getKitchens(db = pool) {
  return (
    await db.query(
      `SELECT ${kitchenColumns} FROM kitchens ORDER BY is_default DESC,name,id`
    )
  ).rows;
}
export async function lockKitchenConfiguration(db) {
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtext('tavomint-kitchen-configuration'))"
  );
}
