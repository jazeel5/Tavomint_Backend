import { PNG } from 'pngjs';

export const DOT_WIDTH = { 80: 576, 58: 420 };
export function rasterize(
  pngBuffer,
  paperWidth,
  { stripHeight = 48, threshold = 180 } = {}
) {
  const targetWidth = DOT_WIDTH[paperWidth];
  if (
    !targetWidth ||
    !Number.isInteger(stripHeight) ||
    stripHeight < 1 ||
    stripHeight > 128
  )
    throw new Error('Invalid receipt raster settings.');
  const png = PNG.sync.read(pngBuffer, { checkCRC: true });
  if (
    Math.abs(png.width - targetWidth) > 2 ||
    png.height < 1 ||
    png.height > 24000
  )
    throw new Error(
      'Rendered receipt dimensions are outside the printer limits.'
    );
  const bytesPerRow = Math.ceil(targetWidth / 8);
  const chunks = [Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0])]; // initialize; left justify
  for (let start = 0; start < png.height; start += stripHeight) {
    const rows = Math.min(stripHeight, png.height - start);
    const data = Buffer.alloc(bytesPerRow * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < targetWidth; x++) {
        const sourceX = Math.min(
          png.width - 1,
          Math.floor((x * png.width) / targetWidth)
        );
        const p = ((start + y) * png.width + sourceX) * 4;
        const alpha = png.data[p + 3] / 255;
        const light =
          (0.2126 * png.data[p] +
            0.7152 * png.data[p + 1] +
            0.0722 * png.data[p + 2]) *
            alpha +
          255 * (1 - alpha);
        if (light < threshold)
          data[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    // Epson GS ( L fn112: normal-density monochrome raster, followed by fn50.
    // 48-row strips stay below 4KB; image width is in dots (not bytes).
    const length = data.length + 10;
    const header = Buffer.from([
      0x1d,
      0x28,
      0x4c,
      length & 255,
      length >> 8,
      48,
      112,
      48,
      1,
      1,
      49,
      targetWidth & 255,
      targetWidth >> 8,
      rows & 255,
      rows >> 8,
    ]);
    chunks.push(
      Buffer.concat([
        header,
        data,
        Buffer.from([0x1d, 0x28, 0x4c, 2, 0, 48, 50]),
      ])
    );
  }
  // Feed to the cutter position and cut; never pulse a cash drawer.
  chunks.push(Buffer.from([0x1b, 0x4a, 24, 0x1d, 0x56, 66, 0]));
  return chunks;
}
