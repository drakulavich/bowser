// screenshot --full-page against the real browser (#373): one test per example of the spec, at a 400×300 viewport.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { openBrowser, type Browser } from "../src/browser.ts";
import { createHandler } from "../src/daemon/server.ts";
import { cmdClose, cmdGoto, cmdOpen } from "../src/commands/navigation.ts";
import { cmdResize } from "../src/commands/interaction.ts";
import { cmdEval } from "../src/commands/scripting.ts";
import { cmdScreenshot } from "../src/commands/snapshot.ts";
import type { CommandContext } from "../src/commands/context.ts";

const block = (color: string, height: string, more = "") => `<div style="height: ${height}; background: ${color}; ${more}"></div>`;
const STRIPES = ["red", "lime", "blue", "black"];
const PAGES: Record<string, string> = {
  local: `${block("red", "100vh")}${block("blue", "600px")}<img loading="lazy" src="/late.svg" style="display: block; width: 400px; height: 100px">${block("black", "40px")}`,
  "fixed-header": `<div style="position: fixed; top: 0px; width: 100%; height: 20px; background: red;"></div>${block("blue", "1000px")}`,
  "sticky-bar": `${block("blue", "500px")}${block("red", "20px", "position: sticky; top: 0px;")}${block("blue", "480px")}`,
  "half-screen": `<style>body { overflow-x: hidden }</style><div style="position: absolute; width: 1000px; height: 1px"></div><div style="padding-top: 50vh">${block("blue", "600px")}</div>${block("black", "40px")}`,
  short: `${block("red", "100px")}<p>Short page</p>`,
  stripes: Array.from({ length: 10 }, (_, i) => block(STRIPES[i % 4]!, "97px")).join(""),
  "body-100": `<style>html, body { height: 100% } body, main { overflow: auto }</style><main style="height: 1000px; background: blue"></main>`,
  snaps: `<style>html { scroll-snap-type: y mandatory } div { scroll-snap-align: start }</style>${STRIPES.map((color) => block(color, "250px")).join("")}`,
  mixed: `<div style="position: fixed; top: 0px; width: 100%; height: 20px; background: red;"></div>${block("blue", "500px")}${block("red", "20px", "position: sticky; top: 0px;")}${block("blue", "480px")}<img loading="lazy" src="/late.svg">`,
  "stays-up": `${block("blue", "1000px")}<script>addEventListener("scroll", () => scrollTo(0, 0))</script>`,
  scrollbars: `<style>::-webkit-scrollbar { width: 15px; height: 15px; background: white }</style>${block("lime", "400px", "width: 400px")}${block("blue", "400px", "width: 1000px")}`,
  wide: `${block("lime", "400px", "width: 400px")}${block("blue", "400px", "width: 1000px")}`,
  pane: `<div id="pane" style="height: 200px; overflow: auto">${block("red", "500px")}</div>${block("blue", "600px")}`,
  grows: `${block("blue", "1000px")}<script>addEventListener("scroll", () => { if (!window.more) window.more = document.body.appendChild(Object.assign(document.createElement("div"), { style: "height: 500px" })); });</script>`,
  app: `<main style="height: 100vh; overflow: auto">${block("red", "300px")}${block("blue", "900px")}</main>`,
  "never-loads": `${block("blue", "400px")}<img src="/never.svg" style="display: block; height: 100px">`,
};

const E2E = process.env.BOWSER_E2E === "1";
describe.skipIf(!E2E)("e2e: screenshot --full-page", () => {
  const ctx: CommandContext = { session: "full-page", json: false };
  let tmp: string;
  let server: ReturnType<typeof Bun.serve>;
  let dpr: number;
  const never = Promise.withResolvers<Response>();

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bowser-full-page-"));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname.slice(1);
        if (path === "never.svg") return never.promise;
        if (path === "late.svg") {
          await Bun.sleep(200);
          return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="400" height="100" fill="lime"/></svg>', {
            headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
          });
        }
        if (path.endsWith(".png")) return new Response(Bun.file(join(tmp, path)));
        return new Response(`<!doctype html><title>${path}</title><style>body { margin: 0 }</style>${PAGES[path] ?? ""}`, {
          headers: { "content-type": "text/html" },
        });
      },
    });
    await cmdOpen(ctx, `${server.url}short`);
    await cmdResize(ctx, "400", "300");
    dpr = Number(await cmdEval(ctx, "devicePixelRatio"));
  });
  afterAll(async () => {
    never.resolve(new Response());
    try {
      await cmdClose(ctx);
    } finally {
      void server?.stop(true);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  const evaluate = async (script: string) => JSON.parse(await cmdEval(ctx, `JSON.stringify(${script})`));
  const PAGE_STATE = "[scrollX, scrollY, document.body.outerHTML]";

  /** Opens the page, takes the image and answers the reply without its path, with the page's state around it. */
  async function shoot(page: string, { scrollTo = 0, fullPage = true } = {}) {
    await cmdGoto(ctx, `${server.url}${page}`);
    await cmdEval(ctx, `scrollTo(0, ${scrollTo})`);
    const before = await evaluate(PAGE_STATE);
    const file = join(tmp, `${page}-${fullPage}.png`);
    const reply = await cmdScreenshot(ctx, { filename: file, fullPage });
    return { file, reply: reply.replace(`wrote ${file} `, ""), before, after: await evaluate(PAGE_STATE) };
  }
  const views: Browser[] = [];
  afterEach(async () => {
    for (const view of views.splice(0)) await view.close();
  });
  /** A handler over a browser of its own on the "mixed" page, two screens tall, scrolled to 200; `capture` runs before each capture. */
  async function withCaptures(capture: (n: number, view: Browser) => void | Promise<void>) {
    const view = await openBrowser({});
    views.push(view);
    await view.resize(400, 600);
    await view.navigate(`${server.url}mixed`);
    await view.evaluate("scrollTo(0, 200)");
    let n = 0;
    const browser = Object.create(view, {
      screenshot: {
        value: async () => {
          await capture(++n, view);
          return view.screenshot();
        },
      },
    }) as Browser;
    return { view, handle: createHandler(browser), file: join(tmp, `failed-${views.length}-${Bun.randomUUIDv7()}.png`) };
  }
  const size = (height: number) => `(${400 * dpr}×${height * dpr})`;

  /** The image read back by the browser: each color down its middle with the CSS pixel it starts at, and its pixels' sum. */
  async function read(file: string): Promise<{ column: string[]; digest: string }> {
    await cmdGoto(ctx, `${server.url}blank`);
    return JSON.parse(
      await cmdEval(
        ctx,
        `(async () => {
          const img = new Image();
          img.src = "/${basename(file)}";
          await img.decode();
          const canvas = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
          const g = canvas.getContext("2d");
          g.drawImage(img, 0, 0);
          const { data } = g.getImageData(0, 0, img.width, img.height);
          const names = { "000": "black", "100": "red", "010": "lime", "001": "blue", "111": "white" };
          const column = [];
          for (let y = 0, last; y < img.height; y++) {
            const i = (y * img.width + img.width / 2) * 4;
            const name = names[[0, 1, 2].map((c) => +(data[i + c] > 127)).join("")] ?? "other";
            if (name !== last) column.push(name + " " + y / ${dpr});
            last = name;
          }
          const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
          return JSON.stringify({ column, digest: [...sum].join() });
        })()`,
      ),
    );
  }

  test("the whole page at the session's viewport: a 100vh block keeps its height, the lazy image and the footer are there", async () => {
    const { reply, file } = await shoot("local");
    expect(reply).toBe(size(1040));
    expect((await read(file)).column).toEqual(["red 0", "blue 300", "lime 900", "black 1000"]);
  }, 30_000);

  test.each([
    ["fixed-header", 1000, ["red 0", "blue 20"]],
    ["sticky-bar", 1000, ["blue 0", "red 500", "blue 520"]],
    ["half-screen", 790, ["white 0", "blue 150", "black 750"]],
    ["body-100", 1000, ["blue 0"]],
    ["snaps", 1000, ["red 0", "lime 250", "blue 500", "black 750"]],
  ])(
    "%s",
    async (page, height, column) => {
      const { reply, file } = await shoot(page);
      expect(reply).toBe(size(height));
      expect((await read(file)).column).toEqual(column);
    },
    30_000,
  );

  test("a page shorter than the viewport gives the image the plain screenshot gives", async () => {
    const [full, plain] = [await shoot("short"), await shoot("short", { fullPage: false })];
    expect(full.reply).toBe(size(300));
    expect((await read(full.file)).digest).toBe((await read(plain.file)).digest);
  }, 30_000);

  test("a page scrolled to its end starts at the top, no row twice or missing", async () => {
    const { reply, file, before } = await shoot("stripes", { scrollTo: 5000 });
    expect(before[1]).toBe(670);
    expect(reply).toBe(size(970));
    expect((await read(file)).column).toEqual(Array.from({ length: 10 }, (_, i) => `${STRIPES[i % 4]} ${i * 97}`));
  }, 30_000);

  test("a page wider than the viewport is cut at the right, and the reply says so", async () => {
    const { reply, file } = await shoot("wide");
    expect(reply).toBe(`${size(800)}; the page is 1000 px wide, the image shows the first 400`);
    expect((await read(file)).column).toEqual(["lime 0", "blue 400"]);
  }, 30_000);

  test("a horizontal scrollbar that takes room, as on a Mac with a mouse, hides no row", async () => {
    const { reply, file } = await shoot("scrollbars");
    expect(reply).toBe(`${size(800)}; the page is 1000 px wide, the image shows the first 400`);
    expect((await read(file)).column).toEqual(["lime 0", "blue 400"]);
  }, 30_000);

  test.each([
    ["pane", 800, "div#pane"],
    ["app", 300, "main"],
  ])(
    "%s: an element that scrolls on its own is named",
    async (page, height, scroller) => {
      expect((await shoot(page)).reply).toBe(`${size(height)}; <${scroller}> scrolls on its own, only its visible part is in the image`);
    },
    30_000,
  );

  test("a page that grows when scrolled is captured at its first height", async () => {
    expect((await shoot("grows")).reply).toBe(`${size(1000)}; the page grew from 1000 to 1500 px, the image ends at 1000`);
  }, 30_000);

  test("an image that never answers holds the capture 5 s, then the reply says so", async () => {
    const { reply, file } = await shoot("never-loads");
    expect(reply).toBe(`${size(500)}; fonts or images still loading`);
    expect((await read(file)).column).toEqual(["blue 0", "white 400"]);
  }, 30_000);

  test.each(["local", "fixed-header", "sticky-bar"])(
    "%s is left as it was: scroll position, style and loading",
    async (page) => {
      const { before, after } = await shoot(page, { scrollTo: 200 });
      expect(before[1]).toBe(200);
      expect(after).toEqual(before);
    },
    30_000,
  );

  test("a page that scrolls back to its top fails and writes nothing", async () => {
    await cmdGoto(ctx, `${server.url}stays-up`);
    const file = join(tmp, "stays-up.png");
    const err = await cmdScreenshot(ctx, { filename: file, fullPage: true }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("screenshot: the page does not scroll to 300 px: it went to 0");
    expect(await Bun.file(file).exists()).toBe(false);
  }, 30_000);

  test.each([
    ["between two captures", 1],
    ["during the last capture", 2],
  ])(
    "a page replaced %s fails and writes nothing",
    async (_, captures) => {
      const { handle, file } = await withCaptures(async (n, view) => {
        if (n === captures) await view.navigate(`${server.url}stripes`);
      });
      const res = await handle({ id: 1, op: "screenshot", args: [file, null, true] });
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("screenshot: the page was replaced while it was captured") });
      expect(await Bun.file(file).exists()).toBe(false);
    },
    30_000,
  );

  test("a capture that fails leaves the page as it was", async () => {
    const { handle, file, view } = await withCaptures((n) => {
      if (n === 2) throw new Error("no capture");
    });
    const before = await view.evaluate(`JSON.stringify(${PAGE_STATE})`);
    expect(JSON.parse(before as string)[1]).toBe(200);
    const res = await handle({ id: 1, op: "screenshot", args: [file, null, true] });
    expect(res).toMatchObject({ ok: false, error: "no capture" });
    expect(await view.evaluate(`JSON.stringify(${PAGE_STATE})`)).toBe(before);
    expect(await Bun.file(file).exists()).toBe(false);
  }, 30_000);
});
