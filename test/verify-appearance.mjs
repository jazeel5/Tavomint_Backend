import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { defaultAppearance } from '../src/modules/appearance/appearance.js';

export async function verifyAppearance({
  test,
  admin,
  cashier,
  BrowserSession,
}) {
  const anonymous = new BrowserSession();
  const original = await anonymous.call('GET', '/appearance');
  const png = new PNG({ width: 2, height: 2 });
  png.data.fill(255);
  const custom = {
    ...defaultAppearance,
    appName: 'Kazan POS',
    theme: 'dark',
    primaryColor: '#224466',
    accentColor: '#aaddff',
    logoDataUrl:
      'data:image/png;base64,' + PNG.sync.write(png).toString('base64'),
  };
  try {
    await test('App branding is public; only administrators with CSRF can change it', async () => {
      assert.deepEqual(
        Object.keys(original).sort(),
        Object.keys(defaultAppearance).sort()
      );
      await anonymous.call('GET', '/auth/csrf');
      await anonymous.call('PUT', '/appearance', custom, 401);
      await cashier.call('PUT', '/appearance', custom, 403);
      await admin.call('PUT', '/appearance', custom, 403, { csrf: false });
      assert.deepEqual(await anonymous.call('GET', '/appearance'), original);
    });
    await test('Saved app name, PNG logo and theme persist without changing receipt settings', async () => {
      const before = await admin.call('GET', '/printing/settings');
      assert.deepEqual(await admin.call('PUT', '/appearance', custom), custom);
      assert.deepEqual(await anonymous.call('GET', '/appearance'), custom);
      assert.deepEqual(await admin.call('GET', '/printing/settings'), before);
      for (const update of [
        { primaryColor: 'url(javascript:alert(1))' },
        { theme: 'unknown' },
        { appName: '' },
        { logoDataUrl: 'https://external.test/logo.png' },
        { token: 'unexpected' },
      ]) {
        await admin.call('PUT', '/appearance', { ...custom, ...update }, 400);
      }
      assert.deepEqual(await anonymous.call('GET', '/appearance'), custom);
    });
  } finally {
    await admin.call('PUT', '/appearance', original);
  }
}
