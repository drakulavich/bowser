// The PNG join of screenshot --full-page (#373). Bun.Image, another decoder, is the reference.
import { expect, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { joinPngs } from "../src/png.ts";

/** A PNG whose rows use the filters 0 to 4 in turn: any bytes are valid in each. */
function png(width: number, height: number, channels: 3 | 4): Uint8Array {
  const raw = Buffer.alloc(height * (width * channels + 1));
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 73 + (i >> 3) * 31) & 255;
  for (let y = 0; y < height; y++) raw[y * (width * channels + 1)] = y % 5;
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, width, 0, 0, 0, height, 8, channels === 4 ? 6 : 2, 0, 0, 0]);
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
