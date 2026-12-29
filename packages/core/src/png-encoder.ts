import * as zlib from 'zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(buf: Buffer): number {
  // Native in Node 22.2+. Keep the existing loop for the earliest supported 22.x releases.
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf);
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function writeChunk(png: Buffer, offset: number, type: string, data: Buffer): number {
  png.writeUInt32BE(data.length, offset);
  png.write(type, offset + 4, 4, 'ascii');
  data.copy(png, offset + 8);
  const end = offset + 8 + data.length;
  png.writeUInt32BE(crc32(png.subarray(offset + 4, end)), end);
  return end + 4;
}

export function rgbaToPng(rgba: Buffer, width: number, height: number): Buffer {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (rgba.length < expected) throw new Error(`Buffer too small: got ${rgba.length}, need ${expected}`);
  const stride = width * 4;
  const filtered = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    filtered[y * (1 + stride)] = 0; // filter type: None
    rgba.copy(filtered, y * (1 + stride) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Write each payload once. The CRC covers the type and data already in the output.
  const idat = zlib.deflateSync(filtered);
  const png = Buffer.alloc(PNG_SIGNATURE.length + 3 * 12 + ihdr.length + idat.length);
  PNG_SIGNATURE.copy(png);
  const afterHeader = writeChunk(png, PNG_SIGNATURE.length, 'IHDR', ihdr);
  const afterData = writeChunk(png, afterHeader, 'IDAT', idat);
  writeChunk(png, afterData, 'IEND', Buffer.alloc(0));
  return png;
}
