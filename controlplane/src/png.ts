import zlib from 'node:zlib';

/**
 * A small PNG reader and writer, enough for the screenshots a browser takes (8 or 16 bits per
 * channel, any colour type, not interlaced) and for the
 * difference pictures drawn from them. It exists so that comparing two screenshots needs no image
 * library on the server.
 */
export interface Raster {
  width: number;
  height: number;
  data: Uint8Array;
} // data is RGBA, 4 bytes per pixel, row by row
export class PngError extends Error {}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Pictures with more pixels than this are not decoded (a 1280 px wide page about 12,000 px tall). */
export const MAX_PIXELS = 16_000_000;

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(buf: Buffer, maxPixels = MAX_PIXELS): Raster {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE))
    throw new PngError('not a PNG image');
  let width = 0,
    height = 0,
    depth = 0,
    colour = -1,
    interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  for (let p = 8; p + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (len > buf.length - p - 12) throw new PngError('the PNG image is cut short');
    const body = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      if (len !== 13) throw new PngError('bad PNG header');
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colour = body[9];
      interlace = body[12];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!width || !height || !(colour in CHANNELS)) throw new PngError('unsupported PNG image');
  if (width * height > maxPixels) throw new PngError('the image is too large to compare');
  if (interlace !== 0) throw new PngError('interlaced PNG images are not supported');
  if (
    ![1, 2, 4, 8, 16].includes(depth) ||
    (depth < 8 && colour !== 0 && colour !== 3) ||
    (depth === 16 && colour === 3)
  )
    throw new PngError(`${depth}-bit PNG images are not supported`);
  if (colour === 3 && !palette) throw new PngError('a palette picture without a palette');
  const bitsPerPixel = CHANNELS[colour] * depth,
    bps = Math.max(1, depth >> 3),
    bpp = Math.max(1, bitsPerPixel >> 3),
    stride = Math.ceil((width * bitsPerPixel) / 8); // bpp: bytes the filters look back
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  } catch {
    throw new PngError('the PNG image data is damaged');
  }
  if (raw.length < (stride + 1) * height) throw new PngError('the PNG image data is cut short');

  // undo the per-row filters
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? px[dst + i - bpp] : 0,
        b = y > 0 ? px[up + i] : 0,
        c = i >= bpp && y > 0 ? px[up + i - bpp] : 0;
      let v: number;
      switch (f) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const pa = Math.abs(b - c),
            pb = Math.abs(a - c),
            pc = Math.abs(a + b - 2 * c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new PngError('bad PNG row filter');
      }
      px[dst + i] = v & 255;
    }
  }

  const data = new Uint8Array(width * height * 4);
  if (depth < 8) {
    // 1, 2 or 4 bits per pixel: grey levels or palette indexes packed into bytes
    const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const bit = x * depth;
        const v = (px[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask;
        const d = (y * width + x) * 4;
        if (colour === 0) {
          const g = Math.round((v * 255) / mask);
          data[d] = data[d + 1] = data[d + 2] = g;
          data[d + 3] = 255;
        } else {
          data[d] = palette![v * 3] ?? 0;
          data[d + 1] = palette![v * 3 + 1] ?? 0;
          data[d + 2] = palette![v * 3 + 2] ?? 0;
          data[d + 3] = trns && v < trns.length ? trns[v] : 255;
        }
      }
    return { width, height, data };
  }
  const sample = (o: number) => px[o]; // the high byte of a 16-bit sample is the first one
  for (let i = 0, n = width * height; i < n; i++) {
    const o = i * bpp,
      d = i * 4;
    switch (colour) {
      case 0: {
        const g = sample(o);
        data[d] = data[d + 1] = data[d + 2] = g;
        data[d + 3] = 255;
        break;
      }
      case 2:
        data[d] = sample(o);
        data[d + 1] = sample(o + bps);
        data[d + 2] = sample(o + 2 * bps);
        data[d + 3] = 255;
        break;
      case 3: {
        const k = px[o] * 3;
        data[d] = palette![k] ?? 0;
        data[d + 1] = palette![k + 1] ?? 0;
        data[d + 2] = palette![k + 2] ?? 0;
        data[d + 3] = trns && px[o] < trns.length ? trns[px[o]] : 255;
        break;
      }
      case 4: {
        const g = sample(o);
        data[d] = data[d + 1] = data[d + 2] = g;
        data[d + 3] = sample(o + bps);
        break;
      }
      default:
        data[d] = sample(o);
        data[d + 1] = sample(o + bps);
        data[d + 2] = sample(o + 2 * bps);
        data[d + 3] = sample(o + 3 * bps);
    }
  }
  return { width, height, data };
}

let table: Uint32Array | null = null;
function crc32(b: Buffer): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

export function encodePng(r: Raster): Buffer {
  const stride = r.width * 4;
  const raw = Buffer.alloc((stride + 1) * r.height);
  for (let y = 0; y < r.height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(r.data.buffer, r.data.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1,
    );
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(r.width, 0);
  head.writeUInt32BE(r.height, 4);
  head[8] = 8;
  head[9] = 6;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', head),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
