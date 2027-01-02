// Joins PNGs of one width, one under another. Bun.Image cannot, and unpacks the whole image to do anything (#373).

import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflate, inflateSync } from "node:zlib";

const SIGNATURE = 8;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** The PNG's unpacked rows, and everything before its pixels: the size, the colour profile. */
function unpack(png: Uint8Array): { head: Uint8Array; rows: Uint8Array; stride: number; bpp: number; height: number } {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const [width, height, depth, channels] = [v.getUint32(16), v.getUint32(20), png[24]!, CHANNELS[png[25]!]];
  if (!channels || depth < 8 || png[28] !== 0) throw new Error(`screenshot: cannot join captures of PNG colour type ${png[25]}, depth ${depth}`);
  const data: Uint8Array[] = [];
  let head = 0;
  for (let at = SIGNATURE; at < png.length;) {
    const length = v.getUint32(at);
    if (v.getUint32(at + 4) === 0x49444154) {
      head ||= at;
      data.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const bpp = (channels * depth) / 8;
  const stride = width * bpp;
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    for (let x = 0, i = y * stride, from = start + 1; x < stride; x++, i++, from++) {
      const a = x >= bpp ? rows[i - bpp]! : 0;
      const b = y > 0 ? rows[i - stride]! : 0;
      let guess = 0;
      if (filter === 1) guess = a;
      else if (filter === 2) guess = b;
      else if (filter === 3) guess = (a + b) >> 1;
      else if (filter === 4) guess = paeth(a, b, x >= bpp && y > 0 ? rows[i - stride - bpp]! : 0);
      rows[i] = raw[from]! + guess;
    }
  }
  return { head: png.slice(0, head), rows, stride, bpp, height };
}

function paeth(a: number, b: number, c: number): number {
  const pa = Math.abs(b - c);
  const pb = Math.abs(a - c);
  const pc = Math.abs(a + b - 2 * c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** The rows `from` to `to` of `png`, each a part of its height from 0 to 1. */
export interface PngPart {
  png: Uint8Array;
  from: number;
  to: number;
}

export async function joinPngs(parts: AsyncIterable<PngPart>): Promise<Uint8Array> {
  let head: Uint8Array | undefined;
  let height = 0;
  async function* rows() {
    for await (const { png, from, to } of parts) {
      const image = unpack(png);
      head ??= image.head;
      const [first, last] = [Math.round(from * image.height), Math.round(to * image.height)];
      const out = Buffer.alloc((last - first) * (image.stride + 1));
      for (let y = first, at = 0; y < last; y++) {
        // Filter 1: each byte less the pixel before it.
        out[at++] = 1;
        for (let x = 0, i = y * image.stride; x < image.stride; x++, i++) out[at++] = image.rows[i]! - (x >= image.bpp ? image.rows[i - image.bpp]! : 0);
      }
      height += last - first;
      yield out;
    }
  }
  const packed = await pipeline(rows, createDeflate({ level: 3 }), (deflated) => buffer(deflated));
  const start = Buffer.from(head!);
  start.writeUInt32BE(height, SIGNATURE + 12);
  start.writeUInt32BE(crc32(start.subarray(SIGNATURE + 4, SIGNATURE + 21)), SIGNATURE + 21);
  return Buffer.concat([start, chunk("IDAT", packed), chunk("IEND", new Uint8Array())]);
}
