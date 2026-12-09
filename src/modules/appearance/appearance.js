import { z } from 'zod';
import { PNG } from 'pngjs';

export const defaultAppearance = Object.freeze({
  appName: 'Tavomint',
  logoDataUrl: '',
  theme: 'light',
  primaryColor: '#193b2d',
  accentColor: '#d9eeab',
});

export function validAppLogo(value) {
  if (value === '') return true;
  if (
    typeof value !== 'string' ||
    value.length > 246000 ||
    !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    return false;
  const encoded = value.slice('data:image/png;base64,'.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (
    bytes.length < 45 ||
    bytes.length > 180 * 1024 ||
    bytes.toString('base64') !== encoded ||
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
  try {
    const decoded = PNG.sync.read(bytes, { checkCRC: true });
    return decoded.width === width && decoded.height === height;
  } catch {
    return false;
  }
}

const color = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i, 'Choose a six-digit hex colour.')
  .transform((value) => value.toLowerCase());
const fields = {
  appName: z
    .string()
    .trim()
    .min(1, 'Enter your app name.')
    .max(60)
    .regex(/^[^\u0000-\u001f\u007f]+$/, 'Use a single line for the app name.'),
  logoDataUrl: z
    .string()
    .max(246000)
    .refine(
      validAppLogo,
      'Upload a PNG logo up to 180 KB and 1024 × 1024 pixels.'
    ),
  theme: z.enum(['light', 'dark', 'system']),
  primaryColor: color,
  accentColor: color,
};
export const appearanceSchema = z.object(fields).strict();

// Public branding returns only this allowlist, never other restaurant settings.
export function parseStoredAppearance(value) {
  const stored =
    value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(
    Object.entries(fields).map(([key, schema]) => {
      const parsed = schema.safeParse(stored[key]);
      return [key, parsed.success ? parsed.data : defaultAppearance[key]];
    })
  );
}
