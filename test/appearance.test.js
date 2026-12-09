import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import {
  appearanceSchema,
  defaultAppearance,
  parseStoredAppearance,
  validAppLogo,
} from '../src/modules/appearance/appearance.js';

const image = (width = 2, height = 2) => {
  const png = new PNG({ width, height });
  png.data.fill(255);
  return 'data:image/png;base64,' + PNG.sync.write(png).toString('base64');
};
test('appearance defaults and public reads expose only branding fields', () => {
  for (const value of [null, undefined, [], 'invalid', {}])
    assert.deepEqual(parseStoredAppearance(value), defaultAppearance);
  assert.deepEqual(
    parseStoredAppearance({
      ...defaultAppearance,
      secret: 'never public',
      theme: 'invalid',
    }),
    defaultAppearance
  );
  assert.equal(
    parseStoredAppearance({ appName: '  Kazan POS  ', primaryColor: '#AABBCC' })
      .appName,
    'Kazan POS'
  );
  assert.equal(
    parseStoredAppearance({ primaryColor: '#AABBCC' }).primaryColor,
    '#aabbcc'
  );
});
test('appearance validates names, themes, colours, and unexpected fields', () => {
  assert.deepEqual(
    appearanceSchema.parse(defaultAppearance),
    defaultAppearance
  );
  for (const theme of ['light', 'dark', 'system'])
    assert.equal(
      appearanceSchema.parse({ ...defaultAppearance, theme }).theme,
      theme
    );
  for (const change of [
    { appName: ' ' },
    { appName: 'x'.repeat(61) },
    { appName: 'a\nb' },
    { theme: 'auto' },
    { primaryColor: 'red' },
    { accentColor: '#fff' },
    { appName: null },
    { logoDataUrl: null },
    { secret: 'not accepted' },
  ]) {
    assert.equal(
      appearanceSchema.safeParse({ ...defaultAppearance, ...change }).success,
      false,
      JSON.stringify(change)
    );
  }
});
test('app logos accept bounded decoded PNG images and reject URLs, SVG, corrupt and oversized images', () => {
  assert.equal(validAppLogo(''), true);
  assert.equal(validAppLogo(image()), true);
  assert.equal(
    appearanceSchema.parse({ ...defaultAppearance, logoDataUrl: image() })
      .logoDataUrl,
    image()
  );
  const corrupt = Buffer.from(image().split(',')[1], 'base64');
  corrupt[corrupt.length - 1] ^= 1;
  for (const value of [
    'https://example.com/logo.png',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/png;base64,YQ==',
    image(1025, 1),
    'data:image/png;base64,' + corrupt.toString('base64'),
    'data:image/png;base64,' + 'A'.repeat(246000),
  ]) {
    assert.equal(validAppLogo(value), false);
  }
});
