import { inflateSync } from 'zlib';
import { rgbaToPng } from '../png-encoder.js';

// A bit-at-a-time reference independent of the encoder and the decoder (which skips CRCs).
function referenceCrc(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (~crc) >>> 0;
}

test('PNG lengths, CRCs and filtered rows agree for a non-square RGBA image', () => {
  const pixels = Buffer.from(Array.from({ length: 24 }, (_, i) => i * 23));
  const png = rgbaToPng(pixels, 3, 2);
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  let offset = 8;
  for (const type of ['IHDR', 'IDAT', 'IEND']) {
    const end = offset + 8 + png.readUInt32BE(offset);
    expect(png.toString('ascii', offset + 4, offset + 8)).toBe(type);
    expect(png.readUInt32BE(end)).toBe(referenceCrc(png.subarray(offset + 4, end)));
    if (type === 'IDAT') {
      expect(inflateSync(png.subarray(offset + 8, end))).toEqual(
        Buffer.concat([Buffer.from([0]), pixels.subarray(0, 12), Buffer.from([0]), pixels.subarray(12)]),
      );
    }
    offset = end + 4;
  }
  expect(offset).toBe(png.length);
});

test('rejects invalid dimensions and short rows before encoding', () => {
  for (const width of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => rgbaToPng(Buffer.alloc(8), width, 1)).toThrow(/dimensions/);
  }
  expect(() => rgbaToPng(Buffer.alloc(7), 2, 1)).toThrow(/too small/);
});
