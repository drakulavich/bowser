// The PNG join of screenshot --full-page (#373). Bun.Image, another decoder, is the reference.
import { expect, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { joinPngs } from "../src/png.ts";

/** A PNG of `height` rows per seed, one seed's under the other's. The rows use the filters 0 to 4 in turn: any bytes are valid in each,
 *  and a seed's first row, of filter 0, takes nothing from the row above it. */
function png(width: number, height: number, channels: 3 | 4, seeds = [0]): Uint8Array {
  const size = height * (width * channels + 1);
  const raw = Buffer.alloc(size * seeds.length);
  for (let i = 0; i < raw.length; i++) raw[i] = ((i % size) * 73 + ((i % size) >> 3) * 31 + seeds[Math.floor(i / size)]! * 57) & 255;
  for (let y = 0; y < height * seeds.length; y++) raw[y * (width * channels + 1)] = (y % height) % 5;
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, width, 0, 0, 0, height * seeds.length, 8, channels === 4 ? 6 : 2, 0, 0, 0]);
  const data = deflateSync(raw);
  // Two IDAT chunks, as an encoder may write.
  const idat = [chunk("IDAT", data.subarray(0, 9)), chunk("IDAT", data.subarray(9))];
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), ...idat, chunk("IEND", new Uint8Array())]);
}
const pixels = (image: Uint8Array) => new Bun.Image(image).png().bytes();

test.each([3, 4] as const)("the parts of an image with %p channels join into the same image", async (channels) => {
  const image = png(50, 250, channels);
  async function* parts() {
    yield { png: image, from: 0, to: 0.6 };
    yield { png: image, from: 0.6, to: 0.6 };
    yield { png: image, from: 0.6, to: 1 };
  }
  const joined = await joinPngs(parts());
  expect(await new Bun.Image(joined).metadata()).toMatchObject({ width: 50, height: 250, format: "png" });
  expect(Buffer.from(await pixels(joined)).equals(Buffer.from(await pixels(image)))).toBe(true);
});

test.each([3, 4] as const)("captures with %p channels and different pixels join one under the other", async (channels) => {
  async function* parts() {
    yield { png: png(50, 100, channels, [1]), from: 0, to: 1 };
    yield { png: png(50, 100, channels, [2]), from: 0, to: 1 };
  }
  const expected = png(50, 100, channels, [1, 2]);
  expect(Buffer.from(await pixels(await joinPngs(parts()))).equals(Buffer.from(await pixels(expected)))).toBe(true);
});
