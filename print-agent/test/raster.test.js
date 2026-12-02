import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { rasterize } from '../src/raster.js';
function image(width, height) {
  const data = new PNG({ width, height });
  data.data.fill(255);
  return data;
}
test('576 dot Epson graphics strips encode pixels, rows, lengths and cut without cash drawer pulse', () => {
  const data = image(576, 49);
  data.data[0] = data.data[1] = data.data[2] = 0;
  const chunks = rasterize(PNG.sync.write(data), 80);
  assert.equal(chunks.length, 4); // initialize,48rows,1row,cut
  const strip = chunks[1];
  assert.deepEqual([...strip.subarray(0, 4)], [29, 40, 76, 138]);
  assert.equal(strip.readUInt16LE(3), 48 * 72 + 10);
  assert.equal(strip.readUInt16LE(11), 576);
  assert.equal(strip.readUInt16LE(13), 48);
  assert.equal(strip[15], 128);
  assert.equal(strip[16], 0);
  assert.deepEqual([...strip.subarray(-7)], [29, 40, 76, 2, 0, 48, 50]);
  assert.deepEqual([...chunks.at(-1)], [27, 74, 24, 29, 86, 66, 0]);
  assert.ok(chunks.every((chunk) => chunk.length < 4096));
});
test('transparent black pixels remain paper white and 58mm right-edge padding stays blank', () => {
  const data = image(420, 1);
  data.data.fill(0);
  const chunks = rasterize(PNG.sync.write(data), 58);
  assert.equal(chunks[1].readUInt16LE(11), 420);
  assert.ok(chunks[1].subarray(15, -7).every((byte) => byte === 0));
  data.data.fill(0);
  for (let i = 3; i < data.data.length; i += 4) data.data[i] = 255;
  const black = rasterize(PNG.sync.write(data), 58)[1];
  assert.equal(black.at(-8), 0xf0);
});
test('raster rejects width mismatch, oversized height and invalid strips', () => {
  assert.throws(
    () => rasterize(PNG.sync.write(image(100, 1)), 80),
    /dimensions/
  );
  assert.throws(
    () => rasterize(PNG.sync.write(image(576, 1)), 80, { stripHeight: 1000 }),
    /settings/
  );
});
