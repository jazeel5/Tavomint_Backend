import { chromium } from 'playwright';
import { DOT_WIDTH } from './raster.js';

export class ReceiptRenderer {
  constructor({ launchOptions = {} } = {}) {
    this.launchOptions = launchOptions;
  }
  async render(job) {
    if (!this.browser?.isConnected())
      this.browser = await chromium.launch({
        headless: true,
        timeout: 20000,
        ...this.launchOptions,
      });
    const mm = job.paperWidth === 80 ? 72 : 52.5;
    const cssWidth = (mm * 96) / 25.4;
    const context = await this.browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: Math.ceil(cssWidth), height: 800 },
      deviceScaleFactor: DOT_WIDTH[job.paperWidth] / cssWidth,
    });
    const deadline = setTimeout(() => {
      void context.close().catch(() => {});
    }, 25000);
    try {
      await context.route('**/*', (route) => route.abort('blockedbyclient'));
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await page.emulateMedia({
        media: 'print',
        colorScheme: 'light',
        reducedMotion: 'reduce',
      });
      const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
      // This security policy precedes every server-supplied element. All logos are
      // embedded raster data URLs; this browser never fetches website/local files.
      const overrides = `<style>html,body{margin:0!important;padding:0!important;background:white!important}#print-document{box-sizing:border-box!important;width:${mm}mm!important;max-width:none!important;margin:0!important;padding:0!important;color:#000!important;background:#fff!important;box-shadow:none!important}*{animation:none!important;transition:none!important}</style>`;
      // Insert CSS as HTML: addStyleTag waits for a DOM callback that does not
      // fire when scripts are disabled in some Chromium versions.
      await page.setContent(policy + job.html + overrides, {
        waitUntil: 'load',
        timeout: 15000,
      });
      const document = page.locator('#print-document');
      if ((await document.count()) !== 1)
        throw new Error('The receipt template is missing its print document.');
      const box = await document.boundingBox();
      if (
        !box ||
        box.height <= 0 ||
        box.height * (DOT_WIDTH[job.paperWidth] / cssWidth) > 24000
      )
        throw new Error(
          'Receipt is empty or longer than the supported 3-metre limit. Split this order before printing.'
        );
      return await document.screenshot({
        type: 'png',
        animations: 'disabled',
        scale: 'device',
        timeout: 15000,
      });
    } finally {
      clearTimeout(deadline);
      await context.close();
    }
  }
  async close() {
    await this.browser?.close();
    this.browser = null;
  }
}
