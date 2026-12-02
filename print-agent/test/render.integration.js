import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { ReceiptRenderer } from '../src/render.js';
import { rasterize } from '../src/raster.js';
test('Chromium renders exact printer raster widths and blocks script/external resources', async () => {
  const renderer = new ReceiptRenderer({
    launchOptions:
      process.env.TEST_CHROME_CHANNEL === 'chrome' ? { channel: 'chrome' } : {},
  });
  try {
    for (const paperWidth of [80, 58]) {
      const html =
        '<!doctype html><html><head><style>#print-document{font:700 18px Arial; color:black}h1{text-align:center}td{vertical-align:top}</style></head><body><article id="print-document"><h1>Tavomint</h1><p>KOT #12 · Takeaway</p><table><tr><td>2 × Biryani ₹240</td></tr></table><p>No onions</p></article><script>document.querySelector("#print-document").remove()</script><img src="https://invalid.example/blocked.png"></body></html>';
      const rendered = await renderer.render({ html, paperWidth });
      const image = PNG.sync.read(rendered);
      assert.ok(
        Math.abs(image.width - (paperWidth === 80 ? 576 : 420)) <= 2,
        `Unexpected render width: ${image.width} for ${paperWidth} mm`
      );
      assert.ok(image.height > 100);
      const strips = rasterize(rendered, paperWidth);
      assert.ok(strips.length > 2);
      assert.equal(strips[1].readUInt16LE(11), paperWidth === 80 ? 576 : 420);
    }
    await assert.rejects(
      renderer.render({
        paperWidth: 80,
        html: '<article>No print wrapper</article>',
      }),
      /missing/
    );
  } finally {
    await renderer.close();
  }
});
