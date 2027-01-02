// createHandler() against a fake Browser: every op reaches the right Browser
// method with the right arguments, and errors come back as { ok: false }.
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import type { ActPhase, Browser } from "../src/browser.ts";
import { createHandler, dispatch, type DaemonState, type Handler, type StuckMark } from "../src/daemon/server.ts";
import { IS_URGENT, type DaemonRequest, type DaemonResponse, type DialogReport } from "../src/daemon/protocol.ts";
import { createGate } from "../src/daemon/gate.ts";
import { createSerializer } from "../src/serialize.ts";
import { waitFor } from "./helpers/daemons.ts";
import { manualClock } from "./helpers/manual-clock.ts";
import { AWAIT_FONTS, FULL_PAGE_END, FULL_PAGE_START, type FullPage, fullPageScrollScript, READ_VIEWPORT } from "../src/page-scripts.ts";

function fakeBrowser(over: Partial<Browser> = {}): Browser & { calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const rec =
    <T>(name: string, ret: T) =>
    async (...a: unknown[]) => {
      calls.push([name, a]);
      return ret;
    };
  const b: Browser & { calls: typeof calls } = {
    calls,
    consoleMessages: rec("consoleMessages", { messages: [] }),
    realUrl: rec("realUrl", "https://x/"),
    realTitle: rec("realTitle", "X"),
    navigate: rec("navigate", undefined),
    evaluate: rec("evaluate", 42),
    click: rec("click", undefined),
    type: rec("type", undefined),
    press: rec("press", undefined),
    hover: rec("hover", true),
    select: rec("select", true),
    setChecked: rec("setChecked", true),
    screenshot: rec("screenshot", Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")),
    resize: rec("resize", undefined),
    back: rec("back", undefined),
    forward: rec("forward", undefined),
    reload: rec("reload", undefined),
    close: rec("close", undefined),
    interrupt: rec("interrupt", true),
    watchNavigation: () => {},
    kickerOpened: false,
    navigationPending: false,
    navigationDestination: async () => "https://x/",
    phase: "idle",
    optionMissing: false,
    ...over,
  };
  return b;
}

// The smallest fake that can prove `state` reads url/title live rather than
// from a cache: fakeBrowser()'s realUrl/realTitle are fixed at construction,
// so `state`'s two DaemonState tests need one whose page can move.
function fakeBrowserWithPage(url: string, title: string): Browser & { setPage(url: string, title: string): void } {
  const page = { url, title };
  return {
    ...fakeBrowser({
      realUrl: async () => page.url,
      realTitle: async () => page.title,
    }),
    setPage(url: string, title: string) {
      page.url = url;
      page.title = title;
    },
  };
}

const req = (op: DaemonRequest["op"], args?: unknown[]): DaemonRequest => ({ id: 7, op, args });
const rep = (op: DaemonRequest["op"], args?: unknown[]): DaemonRequest => ({ ...req(op, args), report: true });

/** The browser calls an op made, without the dialog shim's page reads. */
const actions = (b: { calls: Array<[string, unknown[]]> }) => b.calls.filter(([n]) => n !== "evaluate");

describe("createHandler", () => {
  test("ping answers the package version without touching the browser", async () => {
    const b = fakeBrowser();
    expect(await createHandler(b)(req("ping"))).toEqual({ id: 7, ok: true, result: pkg.version });
    expect(b.calls).toEqual([]);
  });

  test("an urgent ping keeps a timed-out op's action cancelled", async () => {
    let resets = 0;
    const b = fakeBrowser({
      resetActionCancellation: () => {
        resets++;
      },
    });
    await createHandler(b)(req("ping"));
    expect(resets).toBe(0);
    await createHandler(b)(req("state"));
    expect(resets).toBe(1);
  });

  test("state returns the resolved url and title", async () => {
    const b = fakeBrowser();
    expect(await createHandler(b)(req("state"))).toEqual({
      id: 7,
      ok: true,
      result: { url: "https://x/", title: "X" },
    });
  });

  test("state reports the budget the daemon started with (#152)", async () => {
    const b = fakeBrowser();
    expect(await createHandler(b, { budgetMs: 45000 })(req("state"))).toEqual({
      id: 7,
      ok: true,
      result: { url: "https://x/", title: "X", budgetMs: 45000 },
    });
    expect(await createHandler(b, { budgetMs: 0 })(req("state"))).toEqual({
      id: 7,
      ok: true,
      result: { url: "https://x/", title: "X", budgetMs: 0 },
    });
  });

  test("state reports the page's live url and title, not a cached copy", async () => {
    // Two reads with a navigation between them must differ: this fails if
    // DaemonState ever starts caching url/title.
    const browser = fakeBrowserWithPage("https://a.example/", "A");
    const state: DaemonState = {};
    const handle = createHandler(browser, state);
    const first = await handle({ id: 1, op: "state", args: [] });
    browser.setPage("https://b.example/", "B");
    const second = await handle({ id: 2, op: "state", args: [] });
    expect(first).toMatchObject({ ok: true, result: { url: "https://a.example/" } });
    expect(second).toMatchObject({ ok: true, result: { url: "https://b.example/" } });
  });

  test("state omits dialog entirely when none is open", async () => {
    const handle = createHandler(fakeBrowser(), {});
    const res = await handle({ id: 1, op: "state", args: [] });
    expect(res.ok && "dialog" in (res.result as object)).toBe(false);
  });

  test("state reports the daemon's persistent profile, and none when ephemeral", async () => {
    const persistent = await createHandler(fakeBrowser(), { profile: "/p/dir" })(req("state"));
    expect(persistent).toMatchObject({ ok: true, result: { profile: "/p/dir" } });
    const ephemeral = await createHandler(fakeBrowser(), {})(req("state"));
    expect(ephemeral.ok && "profile" in (ephemeral.result as object)).toBe(false);
  });

  test("navigate, select and resize forward their arguments", async () => {
    const b = fakeBrowser();
    const h = createHandler(b);
    await h(req("navigate", ["https://y/"]));
    await h(req("select", ["#s", "blue"]));
    await h(req("resize", [900, 700]));
    expect(actions(b)).toEqual([
      ["navigate", ["https://y/"]],
      ["select", ["#s", "blue"]],
      ["resize", [900, 700]],
    ]);
  });

  test("check and uncheck map to setChecked", async () => {
    const b = fakeBrowser();
    const h = createHandler(b);
    await h(req("check", ["#c"]));
    await h(req("uncheck", ["#c"]));
    expect(actions(b)).toEqual([
      ["setChecked", ["#c", true]],
      ["setChecked", ["#c", false]],
    ]);
  });

  test("screenshot with a path writes the file and returns { path }", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bowser-handler-"));
    try {
      const path = join(dir, "shot.png");
      const res = await createHandler(fakeBrowser())(req("screenshot", [path]));
      expect(res).toEqual({ id: 7, ok: true, result: { path } });
      expect(new Uint8Array(await readFile(path)).slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("screenshot to a .jpg or .jpeg path writes a JPEG, scaled too (#197)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bowser-handler-"));
    try {
      const png = Buffer.from(
        await new Bun.Image(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"))
          .resize(4, 4, { fit: "fill" })
          .png()
          .bytes(),
      );
      const b = fakeBrowser({ evaluate: async () => [2, 2, 2], screenshot: async () => png.toString("base64") });
      const jpg = join(dir, "shot.JPG");
      await createHandler(b)(req("screenshot", [jpg]));
      expect(await new Bun.Image(await readFile(jpg)).metadata()).toEqual({ width: 4, height: 4, format: "jpeg" });
      const jpeg = join(dir, "shot.jpeg");
      await createHandler(b)(req("screenshot", [jpeg, 1]));
      expect(await new Bun.Image(await readFile(jpeg)).metadata()).toEqual({ width: 2, height: 2, format: "jpeg" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("screenshot --scale", () => {
    const ONE_PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const ihdr = (b: Uint8Array) => {
      const v = new DataView(b.buffer, b.byteOffset);
      return [v.getUint32(16), v.getUint32(20)];
    };
    /** A browser at pixel ratio 2 whose capture is a real 4×4 PNG; `captures` counts the captures. */
    async function atRatio2(capture?: () => Promise<string>) {
      const png = Buffer.from(await new Bun.Image(ONE_PX).resize(4, 4, { fit: "fill" }).png().bytes());
      const seen = { captures: 0 };
      const b = fakeBrowser({
        evaluate: async () => [2, 2, 2],
        screenshot: async () => {
          seen.captures++;
          return capture ? capture() : png.toString("base64");
        },
      });
      return { b, seen };
    }
    async function inDir(fn: (path: string) => Promise<void>) {
      const dir = await mkdtemp(join(tmpdir(), "bowser-handler-"));
      try {
        await fn(join(dir, "shot.png"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    test("screenshot --scale below the ratio writes the scaled PNG", async () => {
      await inDir(async (path) => {
        const { b } = await atRatio2();
        expect(await createHandler(b)(req("screenshot", [path, 1]))).toEqual({ id: 7, ok: true, result: { path } });
        expect(ihdr(new Uint8Array(await readFile(path)))).toEqual([2, 2]);
        await createHandler(b)(req("screenshot", [path, 0.1]));
        expect(ihdr(new Uint8Array(await readFile(path)))).toEqual([1, 1]);
      });
    });

    test("screenshot --scale equal to the ratio writes the capture's bytes", async () => {
      await inDir(async (path) => {
        // A greyscale PNG from another encoder: any re-encode by Bun.Image changes its bytes.
        const { b } = await atRatio2(async () => ONE_PX.toString("base64"));
        await createHandler(b)(req("screenshot", [path, 2]));
        expect(Buffer.from(await readFile(path)).equals(ONE_PX)).toBe(true);
      });
    });

    test("screenshot --scale above the ratio writes nothing", async () => {
      await inDir(async (path) => {
        const { b, seen } = await atRatio2();
        expect(await createHandler(b)(req("screenshot", [path, 3]))).toEqual({ id: 7, ok: true, result: { dpr: 2 } });
        expect(await Bun.file(path).exists()).toBe(false);
        expect(seen.captures).toBe(0);
      });
    });

    test("screenshot --scale keeps a failed capture's error", async () => {
      await inDir(async (path) => {
        const { b } = await atRatio2(async () => {
          throw new Error("An unknown error occurred");
        });
        const res = await createHandler(b)(req("screenshot", [path, 1]));
        expect(res).toMatchObject({ ok: false, error: expect.stringContaining("An unknown error occurred") });
        expect(await Bun.file(path).exists()).toBe(false);
      });
    });
  });

  describe("screenshot --full-page (#373)", () => {
    /** A page two screens tall. `on` is called before each answer: with "start", "scroll", "capture" and "end". */
    async function shoot(
      on: (step: string, handle: Handler) => void,
      {
        screen = 2,
        stops = [
          [0, 4],
          [2, 4],
        ] as [at: number, height: number][],
      } = {},
    ) {
      const dir = await mkdtemp(join(tmpdir(), "bowser-handler-"));
      const captures = [BLACK, RED];
      const steps: string[] = [];
      const at = (step: string) => {
        steps.push(step);
        on(step, handle);
      };
      const handle: Handler = createHandler(
        fakeBrowser({
          evaluate: async (script) => {
            if (script === FULL_PAGE_START) {
              at("start");
              return { height: 4, width: 2, viewHeight: 2, viewWidth: 2, screen, stillLoading: false } satisfies FullPage;
            }
            if (script === FULL_PAGE_END) {
              at("end");
              return 4;
            }
            at("scroll");
            return script === fullPageScrollScript(0) ? stops[0] : stops[1];
          },
          screenshot: async () => {
            at("capture");
            return Buffer.from(await new Bun.Image(captures.shift()!).resize(2, 2, { fit: "fill" }).png().bytes()).toString("base64");
          },
        }),
      );
      try {
        const path = join(dir, "shot.png");
        const res = await handle(req("screenshot", [path, null, true]));
        const written = await Bun.file(path).exists();
        const image = written ? await readFile(path) : undefined;
        return { res, steps, written, image, rows: image && (await new Bun.Image(image).metadata()).height };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const BLACK = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
    /** 2×4: two black rows over two red ones. */
    const BLACK_OVER_RED = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAECAYAAACk7+45AAAAF0lEQVR4nGNgYGD4D8Vg4j+I/P8fmQEArXYL9RSu+kIAAAAASUVORK5CYII=",
      "base64",
    );

    test("captures each screen, puts the page back and writes the captures one under the other", async () => {
      const { res, steps, image } = await shoot(() => {});
      expect(res).toMatchObject({ ok: true, result: { fullPage: { height: 4, width: 2 } } });
      expect(steps).toEqual(["start", "scroll", "capture", "scroll", "capture", "end"]);
      expect(await new Bun.Image(image!).png().toBase64()).toBe(await new Bun.Image(BLACK_OVER_RED).png().toBase64());
    });

    test.each([
      ["start", ["start", "end"]],
      ["capture", ["start", "scroll", "capture", "end"]],
      ["end", ["start", "scroll", "capture", "scroll", "capture", "end"]],
    ])("past its time limit at %p it stops, puts the page back and writes nothing", async (when, expected) => {
      const { res, steps, written } = await shoot((step, handle) => {
        if (step === when) handle.cancelAction();
      });
      expect(res).toMatchObject({ ok: false, error: "screenshot: cancelled" });
      expect(steps).toEqual(expected);
      expect(written).toBe(false);
    });

    test.each([
      ["back to the top", [0, 4]],
      ["past the place asked for", [3, 5]],
    ] as [string, [number, number]][])("a page that scrolls %s is refused and put back", async (_, stop) => {
      const { res, steps, written } = await shoot(() => {}, { stops: [[0, 4], stop] });
      expect(res).toMatchObject({ ok: false, error: `screenshot: the page does not scroll to 2 px: it went to ${stop[0]}` });
      expect(steps).toEqual(["start", "scroll", "capture", "scroll", "end"]);
      expect(written).toBe(false);
    });

    test.each([
      ["a last screen that is not full", [1, 3], 3],
      ["a page that lost its last screen", [0, 2], 2],
    ] as [string, [number, number], number][])("%s is joined without a row twice", async (_, stop, rows) => {
      expect(await shoot(() => {}, { stops: [[0, 4], stop] })).toMatchObject({ res: { ok: true }, rows });
    });

    test("a viewport with no height beside its scrollbar is refused before the first capture", async () => {
      const { res, steps, written } = await shoot(() => {}, { screen: 0 });
      expect(res).toMatchObject({ ok: false, error: "screenshot: the viewport has no height beside its scrollbar; run 'bowser resize' to make it taller" });
      expect(steps).toEqual(["start", "end"]);
      expect(written).toBe(false);
    });
  });

  test("a screenshot of the viewport past its time limit writes nothing", async () => {
    const path = join(tmpdir(), `bowser-late-${process.pid}.png`);
    const handle: Handler = createHandler(
      fakeBrowser({
        screenshot: async () => {
          handle.cancelAction();
          return "";
        },
      }),
    );
    expect(await handle(req("screenshot", [path]))).toMatchObject({ ok: false, error: "screenshot: cancelled" });
    expect(await Bun.file(path).exists()).toBe(false);
  });

  describe("screenshot fonts", () => {
    async function inDir(fn: (path: string) => Promise<void>) {
      const dir = await mkdtemp(join(tmpdir(), "bowser-handler-"));
      try {
        await fn(join(dir, "shot.png"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    /** A browser whose evaluate answers AWAIT_FONTS with `answer()` and READ_VIEWPORT with ratio 2,
     *  recording every evaluate and capture in `calls`. */
    function withFonts(answer: () => unknown) {
      const b = fakeBrowser({
        evaluate: async (expr) => {
          b.calls.push(["evaluate", [expr]]);
          return expr === AWAIT_FONTS ? answer() : [2, 2, 2];
        },
      });
      return b;
    }
    const steps = (b: ReturnType<typeof fakeBrowser>) =>
      b.calls.filter(([name]) => name === "evaluate" || name === "screenshot").map(([name, a]) => (name === "evaluate" ? a[0] : name));

    test("screenshot waits for fonts before it captures", async () => {
      await inDir(async (path) => {
        const plain = withFonts(() => false);
        await createHandler(plain)(req("screenshot", [path]));
        expect(steps(plain)).toEqual([AWAIT_FONTS, "screenshot"]);
        const scaled = withFonts(() => false);
        await createHandler(scaled)(req("screenshot", [path, 2]));
        expect(steps(scaled)).toEqual([AWAIT_FONTS, READ_VIEWPORT, "screenshot"]);
      });
    });

    test("fonts still loading are reported and the file is still written", async () => {
      await inDir(async (path) => {
        const b = withFonts(() => true);
        expect(await createHandler(b)(req("screenshot", [path]))).toEqual({
          id: 7,
          ok: true,
          result: { path, fontsLoading: true },
        });
        expect(await Bun.file(path).exists()).toBe(true);
      });
    });

    test("a failed font wait fails the screenshot", async () => {
      await inDir(async (path) => {
        const b = withFonts(() => {
          throw new Error("page gone");
        });
        const res = await createHandler(b)(req("screenshot", [path]));
        expect(res).toMatchObject({ ok: false, error: expect.stringContaining("page gone") });
        expect(b.calls.some(([name]) => name === "screenshot")).toBe(false);
      });
    });
  });

  test("a click is given the time left until the handler's deadline, so its own timeout is answered before the budget's timer (#112, #267)", async () => {
    const b = fakeBrowser();
    const deadline = Date.now() + 1000;
    await createHandler(b)(req("click", ["#a", "d1"]), deadline);
    const [, args] = b.calls.find(([name]) => name === "click")!;
    expect(args[0]).toBe("#a");
    expect(args[1]).toBeGreaterThan(950);
    expect(args[1]).toBeLessThanOrEqual(1000);
  });

  test("a click's doc reaches browser.click after the time left, which never takes its place (#111, #112)", async () => {
    const b = fakeBrowser();
    await createHandler(b)(req("click", ["#a", "d1"]), Date.now() + 1000);
    const [, args] = b.calls.find(([name]) => name === "click")!;
    expect(args[0]).toBe("#a");
    expect(args[1]).toBeGreaterThan(950);
    expect(args[2]).toBe("d1");
  });

  for (const [op, args, name, at] of [
    ["hover", ["#a", "d1"], "hover", 2],
    ["select", ["#a", "v", "d1"], "select", 3],
    ["check", ["#a", "d1"], "setChecked", 3],
    ["uncheck", ["#a", "d1"], "setChecked", 3],
  ] as const) {
    test(`${op} is given the time left until the handler's deadline, after its doc (#270)`, async () => {
      const b = fakeBrowser();
      await createHandler(b)(req(op, [...args]), Date.now() + 1000);
      const [, got] = b.calls.find(([n]) => n === name)!;
      expect(got[at - 1]).toBe("d1");
      expect(got[at]).toBeGreaterThan(950);
      expect(got[at]).toBeLessThanOrEqual(1000);
    });

    test(`${op}'s own wait running out answers '${op}' timed out after the budget (#270)`, async () => {
      const timedOut = async (selector: unknown) => {
        throw new Error(`timeout waiting for '${String(selector)}' to be actionable`);
      };
      const replies: DaemonResponse[] = [];
      const lane = {
        handle: createHandler(fakeBrowser({ hover: timedOut, select: timedOut, setChecked: timedOut })),
        serialize: createSerializer(),
        timeoutMs: 5000,
        reply: (r: DaemonResponse) => {
          replies.push(r);
        },
      };
      dispatch({ id: 1, op, args: [...args] }, lane);
      await waitFor(() => replies.length === 1);
      expect(replies).toEqual([{ id: 1, ok: false, error: `'${op}' timed out after 5000ms` }]);
    });
  }

  test("a slow read of the dialog log after an action does not hold its answer past the deadline (#323)", async () => {
    const clock = manualClock();
    const b = fakeBrowser({
      // Uses all the time it is given, as select does when its option never appears.
      select: (_s, _v, _d, ms) => new Promise((r) => clock.setTimeout(() => r(false), ms!)),
      // Every page read takes 120 ms, as on a slow WebKit runner.
      evaluate: () => new Promise((r) => clock.setTimeout(() => r(undefined), 120)),
    });
    const res = createHandler(b, {}, clock)(req("select", ["#a", "nosuch", "d1"]), 950);
    expect(await clock.fulfilledAt(res)).toBe(950);
    expect(await res).toEqual({ id: 7, ok: true, result: false });
  });

  test("a select still running at its timeout, with its option known to be missing, answers that (#317)", async () => {
    const b = fakeBrowser({ select: () => new Promise(() => {}), optionMissing: true });
    const h = createHandler(b);
    const replies: DaemonResponse[] = [];
    dispatch(req("select", ["#a", "nosuch", "d1"]), {
      handle: h,
      soFar: h.soFar,
      serialize: createSerializer(),
      timeoutMs: 100,
      reply: (r) => void replies.push(r),
    });
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 7, ok: true, result: false }]);
  });

  test("the dialogs a late read of the log finds go with the next reply (#323)", async () => {
    const clock = manualClock();
    let reads = 0;
    const b = fakeBrowser({
      select: (_s, _v, _d, ms) => new Promise((r) => clock.setTimeout(() => r(false), ms!)),
      // The second read, after the select, is the slow one, and it finds an alert.
      evaluate: () =>
        new Promise((r) =>
          clock.setTimeout(() => r(++reads === 2 ? JSON.stringify([{ type: "alert", message: "hi", state: "dismissed" }]) : "[]"), reads === 1 ? 120 : 0),
        ),
    });
    const h = createHandler(b, {}, clock);
    const first = h(rep("select", ["#a", "nosuch", "d1"]), 950);
    await clock.fulfilledAt(first);
    expect(await first).toEqual({ id: 7, ok: true, result: false });
    const next = h(rep("click", ["#b", "d1"]), 5000);
    await clock.fulfilledAt(next);
    expect((await next).dialogs).toEqual([{ type: "alert", message: "hi", state: "dismissed" }]);
  });

  test("a hover with no doc gets the time left at its own index, and doc stays undefined (#270)", async () => {
    const b = fakeBrowser();
    await createHandler(b)(req("hover", ["#a"]), Date.now() + 1000);
    const [, got] = b.calls.find(([n]) => n === "hover")!;
    expect(got[1]).toBeUndefined();
    expect(got[2]).toBeGreaterThan(950);
  });

  for (const [op, args] of [
    ["check", ["#a", "d1"]],
    ["uncheck", ["#a", "d1"]],
    ["select", ["#a", "v", "d1"]],
  ] as const) {
    test(`${op} answers the browser's gone and passes it the doc (#111)`, async () => {
      const seen: unknown[] = [];
      const gone = async (...a: unknown[]) => {
        seen.push(a[2]);
        return { gone: true } as const;
      };
      const b = fakeBrowser({ setChecked: gone, select: gone });
      expect(await createHandler(b)(req(op, [...args]))).toEqual({ id: 7, ok: true, result: { gone: true } });
      expect(seen).toEqual(["d1"]);
    });
  }

  test("a click with no budget is given no timeout", async () => {
    const b = fakeBrowser();
    await createHandler(b)(req("click", ["#a", "d1"]));
    expect(b.calls.find(([name]) => name === "click")).toEqual(["click", ["#a", undefined, "d1"]]);
  });

  test("a throwing browser method becomes { ok: false, error }", async () => {
    const b = fakeBrowser({
      click: async () => {
        throw new Error("click: element not found");
      },
    });
    expect(await createHandler(b)(req("click", ["#nope", "d1"]))).toEqual({
      id: 7,
      ok: false,
      error: "click: element not found",
    });
  });

  // Spec F34: after its web process died twice, WebKit fails every page op
  // with this message; the reply names the crash and the way out.
  test("the engine's dead-page message becomes the crash message; other errors pass through", async () => {
    const dead = async () => {
      throw new Error("JavaScript execution returned a result of an unsupported type");
    };
    const crashed = "the page crashed (its web process exited); run 'bowser reload' or 'bowser goto <url>'";
    const b = fakeBrowser({ evaluate: dead, click: dead });
    expect(await createHandler(b)(req("evaluate", ["1+1"]))).toEqual({ id: 7, ok: false, error: crashed });
    expect(await createHandler(b)(req("click", ["#a", "d1"]))).toEqual({ id: 7, ok: false, error: crashed });
    const other = fakeBrowser({
      evaluate: async () => {
        throw new Error("TypeError: x is not a function");
      },
    });
    expect(await createHandler(other)(req("evaluate", ["x()"]))).toEqual({
      id: 7,
      ok: false,
      error: "TypeError: x is not a function",
    });
  });

  // ET-07: `eval "new Promise(() => {})"` failed with WebKit's own words
  // when the page collected the promise first (1 of 2 runs, 2026-10-27).
  test("WebKit's message for a dropped call names both causes: a promise that never settles, or a navigation", async () => {
    const b = fakeBrowser({
      evaluate: async () => {
        throw new Error("Completion handler for function call is no longer reachable");
      },
    });
    expect(await createHandler(b)(req("evaluate", ["new Promise(() => {})"]))).toEqual({
      id: 7,
      ok: false,
      error:
        "the page dropped the call before it answered: the expression returned a promise that never settles, or the page navigated or reloaded while it ran; run 'bowser snapshot' to see the page",
    });
  });

  // The measured behaviour (spec F34, measured manually): a dead page fails
  // every page op until `reload`, which brings it back. The daemon reloads
  // nothing by itself, and after the reload ops answer again.
  test("a crashed page keeps failing, is not reloaded by the daemon, and works after reload", async () => {
    const crashed = "the page crashed (its web process exited); run 'bowser reload' or 'bowser goto <url>'";
    let dead = true;
    const b = fakeBrowser({
      evaluate: async () => {
        if (dead) throw new Error("JavaScript execution returned a result of an unsupported type");
        // The shim's answer crosses as JSON text (#76).
        return JSON.stringify({ value: 2, dialogs: [] });
      },
      reload: async () => {
        b.calls.push(["reload", []]);
        dead = false;
      },
    });
    const h = createHandler(b);
    expect(await h(req("evaluate", ["1+1"]))).toEqual({ id: 7, ok: false, error: crashed });
    expect(await h(req("evaluate", ["1+1"]))).toEqual({ id: 7, ok: false, error: crashed });
    expect(b.calls.filter(([n]) => n === "reload")).toEqual([]);
    expect(await h(req("reload"))).toEqual({ id: 7, ok: true });
    expect(await h(req("evaluate", ["1+1"]))).toEqual({ id: 7, ok: true, result: 2 });
  });

  test("an unknown op on the wire is rejected, not thrown", async () => {
    const res = await createHandler(fakeBrowser())({ id: 7, op: "dblclick" as DaemonRequest["op"], args: [] });
    expect(res).toEqual({ id: 7, ok: false, error: "unknown op: dblclick" });
  });

  test.serial("shutdown replies before the process exits", async () => {
    // The daemon writes the reply from handle().then(...); the exit must be a
    // macrotask or it runs first and every close hangs (PR 3, Ruling 4).
    const order: string[] = [];
    const realExit = process.exit;
    process.exit = ((code?: number) => {
      order.push(`exit:${code}`);
    }) as never;
    const b = fakeBrowser();
    try {
      await createHandler(b)(req("shutdown")).then((res) => {
        order.push(`reply:${res.ok}`);
      });
      await waitFor(() => order.length >= 2, 3000);
    } finally {
      process.exit = realExit;
    }
    expect(order).toEqual(["reply:true", "exit:0"]);
    expect(b.calls).toEqual([["close", []]]);
  });

  test("a prototype key is an unknown op, not a lookup hit", async () => {
    const res = await createHandler(fakeBrowser())({ id: 7, op: "toString" as DaemonRequest["op"], args: [] });
    expect(res).toEqual({ id: 7, ok: false, error: "unknown op: toString" });
  });
});

test("ping and shutdown are the urgent ops, and nothing else is", () => {
  expect([...IS_URGENT].sort()).toEqual(["ping", "shutdown"]);
});

test("an urgent op answers while a queued op is wedged", async () => {
  // The regression this guards: route urgent ops through the serializer and
  // `ping` waits for the wedged op, so a stuck daemon can never be shut down.
  const replies: string[] = [];
  let release!: () => void;
  const wedged = new Promise<void>((r) => {
    release = r;
  });
  const serialize = createSerializer();
  const lane = {
    handle: async (req: DaemonRequest) => {
      if (req.op !== "ping") await wedged;
      return { id: req.id, ok: true as const, result: req.op };
    },
    serialize,
    timeoutMs: 0,
    reply: (res: DaemonResponse) => {
      replies.push(String(res.ok && res.result));
    },
  };

  dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
  dispatch({ id: 2, op: "ping", args: [] }, lane);
  await waitFor(() => replies.length >= 1, 3000);

  // ping answered; click is still stuck behind its own wedge.
  expect(replies).toEqual(["ping"]);
  release();
  await waitFor(() => replies.length >= 2, 3000);
  expect(replies).toEqual(["ping", "click"]);
});

test("a queued op that overruns its budget answers with a timeout error", async () => {
  // Both tests above pass timeoutMs: 0, which turns the per-op budget off, so
  // neither reaches the timeout branch. Without this the whole per-op budget
  // could be deleted and the suite would stay green — the final review of
  // PR 6 proved exactly that by deleting it.
  const replies: DaemonResponse[] = [];
  const lane = {
    handle: () => new Promise<DaemonResponse>(() => {}), // never settles
    serialize: createSerializer(),
    timeoutMs: 5,
    reply: (res: DaemonResponse) => {
      replies.push(res);
    },
  };
  dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
  await waitFor(() => replies.length >= 1, 3000);
  expect(replies).toEqual([{ id: 1, ok: false, error: "'click' timed out after 5ms" }]);
});

test("a timeout while awaiting navigation says the click was delivered", async () => {
  const b = fakeBrowser({ phase: "awaiting-navigation", click: () => new Promise<void>(() => {}) });
  const replies: DaemonResponse[] = [];
  const lane = {
    handle: createHandler(b),
    serialize: createSerializer(),
    timeoutMs: 20,
    phase: () => b.phase,
    reply: (r: DaemonResponse) => {
      replies.push(r);
    },
  };
  dispatch({ id: 1, op: "click", args: ["#go"], cmd: "click" }, lane);
  dispatch({ id: 2, op: "click", args: ["#go"], cmd: "fill" }, { ...lane, serialize: createSerializer() });
  await waitFor(() => replies.length >= 2, 3000);
  expect(replies).toEqual([
    {
      id: 1,
      ok: false,
      error: "'click' timed out after 20ms waiting for the page it opened; the click was delivered, check the page before retrying",
    },
    {
      id: 2,
      ok: false,
      error:
        "'fill' timed out after 20ms waiting for the page its click opened; the click was delivered but the fill did not finish, check the page before retrying",
    },
  ]);
});

// #115: a click whose page handler outlasts the budget had reached the page,
// and the plain message made an agent retry and add to the cart twice.
describe("a timeout says how far the action got, per phase", () => {
  const cases: Array<[ActPhase, string, string]> = [
    ["idle", "'click' timed out after 20ms", "'fill' timed out after 20ms (in its 'click' step)"],
    ["waiting", "'click' timed out after 20ms", "'fill' timed out after 20ms (in its 'click' step)"],
    [
      "acting",
      "'click' timed out after 20ms; the click may have been delivered, check the page before retrying",
      "'fill' timed out after 20ms (in its 'click' step); the click may have been delivered but the fill did not finish, check the page before retrying",
    ],
    [
      "delivered",
      "'click' timed out after 20ms; the click was delivered, check the page before retrying",
      "'fill' timed out after 20ms (in its 'click' step); the click was delivered but the fill did not finish, check the page before retrying",
    ],
    [
      "awaiting-navigation",
      "'click' timed out after 20ms waiting for the page it opened; the click was delivered, check the page before retrying",
      "'fill' timed out after 20ms waiting for the page its click opened; the click was delivered but the fill did not finish, check the page before retrying",
    ],
  ];
  for (const [phase, own, step] of cases) {
    test(phase, async () => {
      const b = fakeBrowser({ phase, click: () => new Promise<void>(() => {}) });
      const replies: DaemonResponse[] = [];
      const lane = {
        handle: createHandler(b),
        serialize: createSerializer(),
        timeoutMs: 20,
        phase: () => b.phase,
        reply: (r: DaemonResponse) => {
          replies.push(r);
        },
      };
      dispatch({ id: 1, op: "click", args: ["#go"], cmd: "click" }, lane);
      dispatch({ id: 2, op: "click", args: ["#go"], cmd: "fill" }, { ...lane, serialize: createSerializer() });
      await waitFor(() => replies.length >= 2, 3000);
      expect(replies).toEqual([
        { id: 1, ok: false, error: own },
        { id: 2, ok: false, error: step },
      ]);
    });
  }
});

test("an op that overruns its budget: the timeout reply carries the reports queued before it, and its own late ones wait for the next printing request", async () => {
  let release!: () => void;
  const hang = new Promise<void>((r) => {
    release = r;
  });
  const b = webkitBrowser();
  b.click = async () => {
    await hang;
    b.page("prompt", "name?", "def");
  };
  const handle = createHandler(b);
  // An op that prints nothing reads the page's confirm and leaves it queued.
  await handle(req("evaluate", ["window.confirm('sure?')"]));
  const replies: DaemonResponse[] = [];
  const settled: number[] = [];
  const lane = {
    handle: async (r: DaemonRequest) => {
      const res = await handle(r);
      settled.push(r.id);
      return res;
    },
    serialize: createSerializer(),
    timeoutMs: 20,
    reply: (r: DaemonResponse) => {
      replies.push(r);
    },
    timedOut: handle.timedOut,
  };
  dispatch({ id: 1, op: "click", args: ["#go"], report: true }, lane);
  await waitFor(() => replies.length >= 1, 3000);
  expect(replies).toEqual([
    {
      id: 1,
      ok: false,
      error: "'click' timed out after 20ms",
      dialogs: [{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }],
    },
  ]);
  release();
  await waitFor(() => settled.length >= 1, 3000);
  // The late op's report was not spent on a reply nobody reads.
  expect((await handle(rep("evaluate", ["1"]))).dialogs).toEqual([
    { type: "prompt", message: "name?", defaultValue: "def", state: "dismissed", unanswered: true },
  ]);
});

test("a timed-out request that prints nothing leaves the queued reports alone", async () => {
  const b = webkitBrowser();
  b.click = async () => {
    await new Promise(() => {});
  };
  const handle = createHandler(b);
  await handle(req("evaluate", ["window.confirm('sure?')"]));
  const replies: DaemonResponse[] = [];
  dispatch(
    { id: 1, op: "click", args: ["#go"] },
    {
      handle,
      serialize: createSerializer(),
      timeoutMs: 20,
      reply: (r) => {
        replies.push(r);
      },
      timedOut: handle.timedOut,
    },
  );
  await waitFor(() => replies.length >= 1, 3000);
  expect(replies).toEqual([{ id: 1, ok: false, error: "'click' timed out after 20ms" }]);
  expect((await handle(rep("evaluate", ["1"]))).dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }]);
});

test("a non-urgent op waits its turn behind the one before it", async () => {
  // The other half: without the serializer two ops could touch the WebView
  // at once. Proves the urgent lane above is a real exception, not the norm.
  const replies: string[] = [];
  let release!: () => void;
  const first = new Promise<void>((r) => {
    release = r;
  });
  const serialize = createSerializer();
  const lane = {
    handle: async (req: DaemonRequest) => {
      if (req.id === 1) await first;
      return { id: req.id, ok: true as const, result: req.op };
    },
    serialize,
    timeoutMs: 0,
    reply: (res: DaemonResponse) => {
      replies.push(String(res.ok && res.result));
    },
  };

  dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
  dispatch({ id: 2, op: "type", args: ["hi"] }, lane);
  // Negative check: type must not answer while click holds the lane.
  await Bun.sleep(20);
  expect(replies).toEqual([]);
  release();
  await waitFor(() => replies.length >= 2, 3000);
  expect(replies).toEqual(["click", "type"]);
});

// ET-38: a client killed mid-op leaves nobody to answer. Its running op gets
// `closedMs` to finish, then is ended as a timeout would end it, even with no
// budget; what it queued is dropped.
describe("a closed connection", () => {
  function connection() {
    const closing = new Set<() => void>();
    return {
      onClose: (fn: () => void) => {
        closing.add(fn);
        return () => {
          closing.delete(fn);
        };
      },
      close: () => {
        for (const fn of [...closing]) fn();
      },
    };
  }

  test("ends its running op with no budget after closedMs: the op is recovered after the grace, and nothing is written to it", async () => {
    const replies: DaemonResponse[] = [];
    let recoveries = 0;
    const c = connection();
    const lane = {
      handle: () => new Promise<DaemonResponse>(() => {}),
      serialize: createSerializer(),
      timeoutMs: 0,
      reply: (r: DaemonResponse) => {
        replies.push(r);
      },
      recover: async () => {
        recoveries++;
        return false;
      },
      onClose: c.onClose,
      closedMs: 10,
    };
    dispatch({ id: 1, op: "navigate", args: ["https://never/"] }, lane);
    await Bun.sleep(5);
    c.close();
    await waitFor(() => recoveries === 1, 5000);
    expect(replies).toEqual([]);
  });

  // ET-29: a killed upgrade restart's page reload took 4 s, past the 2 s
  // recovery grace a timeout would give it.
  test("lets its running op finish within closedMs, past the recovery grace: no recovery", async () => {
    let recoveries = 0;
    let settled = false;
    const c = connection();
    const lane = {
      handle: async (req: DaemonRequest) => {
        await Bun.sleep(2500);
        settled = true;
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: 0,
      reply: () => {},
      recover: async () => {
        recoveries++;
        return false;
      },
      onClose: c.onClose,
      closedMs: 3000,
    };
    dispatch({ id: 1, op: "navigate", args: ["https://slow/"] }, lane);
    await Bun.sleep(5);
    c.close();
    await waitFor(() => settled, 5000);
    expect(recoveries).toBe(0);
  });

  test("drops its queued op, so the op never runs", async () => {
    const ran: number[] = [];
    let release!: () => void;
    const first = new Promise<void>((r) => {
      release = r;
    });
    const c = connection();
    const lane = {
      handle: async (req: DaemonRequest) => {
        ran.push(req.id);
        if (req.id === 1) await first;
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: 0,
      reply: () => {},
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, { ...lane, onClose: c.onClose });
    c.close();
    release();
    await waitFor(() => !lane.serialize.running, 3000);
    await Bun.sleep(5);
    expect(ran).toEqual([1]);
  });
});

// F9: a request's budget runs from the moment the daemon receives it, queue
// time included, so one op that never settles cannot hold the requests behind
// it past their own budgets.
describe("the queue-time budget", () => {
  const QUEUED = (op: string, ms: number, prev: string) =>
    `'${op}' timed out after ${ms}ms (waiting for '${prev}', which timed out and is still running; run 'bowser close' if the session stays stuck)`;

  test("a request still queued behind a timed-out op fails at its own deadline, and never runs", async () => {
    const replies: Array<[number, DaemonResponse]> = [];
    const ran: number[] = [];
    let release!: () => void;
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    const t0 = Date.now();
    const lane = {
      handle: async (req: DaemonRequest) => {
        ran.push(req.id);
        if (req.id === 1) await stuck;
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: 400,
      reply: (res: DaemonResponse) => {
        replies.push([Date.now() - t0, res]);
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    await Bun.sleep(50); // the scenario: op 2 arrives 50 ms after op 1
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane);
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 1, ok: false, error: "'click' timed out after 400ms" },
      { id: 2, ok: false, error: QUEUED("evaluate", 400, "click") },
    ]);
    // Its deadline counts from receipt (50 ms), so it answers near 450 ms;
    // timed from when the first op timed out (400 ms), it would answer near
    // 800. The threshold sits between them.
    expect(replies[1]![0]).toBeLessThan(625);
    release();
    // Negative check: the dropped request must not run once the lane frees.
    await Bun.sleep(20);
    // Its client was already told it failed, so it is dropped, not run late.
    expect(ran).toEqual([1]);
  });

  test("F21: a queued step names its command and keeps the waiting tail", async () => {
    const replies: DaemonResponse[] = [];
    const lane = {
      handle: () => new Promise<DaemonResponse>(() => {}), // never settles
      serialize: createSerializer(),
      timeoutMs: 30,
      reply: (res: DaemonResponse) => {
        replies.push(res);
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"], cmd: "click" }, lane);
    dispatch({ id: 2, op: "evaluate", args: ["1"], cmd: "snapshot" }, lane);
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies).toEqual([
      { id: 1, ok: false, error: "'click' timed out after 30ms" },
      {
        id: 2,
        ok: false,
        error:
          "'snapshot' timed out after 30ms (in its 'evaluate' step) (waiting for 'click', which timed out and is still running; run 'bowser close' if the session stays stuck)",
      },
    ]);
  });

  test("a request that reaches the head of the queue in time runs, on its remaining budget", async () => {
    const replies: DaemonResponse[] = [];
    const lane = {
      handle: async (req: DaemonRequest) => {
        await Bun.sleep(req.id === 1 ? 30 : 0);
        return { id: req.id, ok: true as const, result: req.op };
      },
      serialize: createSerializer(),
      timeoutMs: 200,
      reply: (res: DaemonResponse) => {
        replies.push(res);
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane);
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies).toEqual([
      { id: 1, ok: true, result: "click" },
      { id: 2, ok: true, result: "evaluate" },
    ]);
  });

  test("a request that reaches the head of the queue with too little budget left times out running, with the plain message", async () => {
    // Its budget counts from receipt, so it may start with a sliver left and
    // overrun it while running. It was not queued at its deadline, so it
    // gets no "waiting for" tail (seen on CI, run 36299769857).
    const replies: Array<[number, DaemonResponse]> = [];
    const BUDGET = 1000,
      RUN = 600;
    const t0 = Date.now();
    const lane = {
      handle: async (req: DaemonRequest) => {
        await Bun.sleep(RUN);
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: BUDGET,
      reply: (res: DaemonResponse) => {
        replies.push([Date.now() - t0, res]);
      },
    };
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane);
    dispatch({ id: 2, op: "evaluate", args: ["location.href"] }, lane);
    await waitFor(() => replies.length >= 2, 3 * BUDGET);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 1, ok: true },
      { id: 2, ok: false, error: `'evaluate' timed out after ${BUDGET}ms` },
    ]);
    // Still bounded by its budget from receipt (BUDGET), not from its start
    // (RUN + BUDGET).
    expect(replies[1]![0]).toBeLessThan(BUDGET + RUN / 2);
  });

  test("ping still answers at once while the queue is wedged past every budget", async () => {
    const replies: DaemonResponse[] = [];
    const lane = {
      handle: async (req: DaemonRequest) => {
        if (req.op !== "ping") await new Promise(() => {});
        return { id: req.id, ok: true as const, result: req.op };
      },
      serialize: createSerializer(),
      timeoutMs: 10,
      reply: (res: DaemonResponse) => {
        replies.push(res);
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane);
    await waitFor(() => replies.length >= 2, 3000);
    dispatch({ id: 3, op: "ping", args: [] }, lane);
    await waitFor(() => replies.length >= 3, 3000);
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(replies[2]).toEqual({ id: 3, ok: true, result: "ping" });
  });

  test("an op that times out while running tries recovery once, and the queue waits for it", async () => {
    const events: string[] = [];
    let release!: () => void;
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    let settled = false;
    let recovered!: () => void;
    const lane = {
      handle: async (req: DaemonRequest) => {
        events.push(`run ${req.op}`);
        if (req.id === 1) {
          await stuck;
          settled = true;
        }
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: 20,
      reply: (res: DaemonResponse) => {
        events.push(`reply ${res.id} ${res.ok}`);
      },
      recover: () => {
        events.push("recover");
        return new Promise<boolean>((r) => {
          recovered = () => {
            events.push("recovered");
            r(true);
          };
        });
      },
    };
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane);
    // Timed out at 20 ms, still stuck when the grace (the 20 ms budget,
    // under RECOVERY_GRACE_MS) ends at 40: the recovery runs.
    await waitFor(() => events.includes("recover"), 3000);
    // The interrupt frees the stuck op, as reload() does a stuck evaluate.
    release();
    await waitFor(() => settled, 3000);
    // Queued now, with a fresh budget: it waits for the recovery to finish,
    // so it never overlaps the reload's navigation.
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane);
    // Negative check: op 2 must not run before the recovery ends.
    await Bun.sleep(5);
    expect(events).toEqual(["run evaluate", "reply 1 false", "recover"]);
    recovered();
    await waitFor(() => events.includes("reply 2 true"), 3000);
    expect(events).toEqual(["run evaluate", "reply 1 false", "recover", "recovered", "run evaluate", "reply 2 true"]);
  });

  test("an op that settles within the grace after its timeout is not recovered, and the next op does not wait out the grace", async () => {
    let recoveries = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const replies: Array<[number, DaemonResponse]> = [];
    const BUDGET = 300;
    const lane = {
      handle: async (req: DaemonRequest) => {
        if (req.id === 1) await slow;
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: BUDGET,
      reply: (res: DaemonResponse) => {
        replies.push([Date.now(), res]);
      },
      recover: async () => {
        recoveries++;
        return false;
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    await waitFor(() => replies.length >= 1, 3000);
    // Queued behind the timed-out op, which then settles within its grace
    // (the budget, under RECOVERY_GRACE_MS): slow, not stuck.
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane);
    const settledAt = Date.now();
    release();
    await waitFor(() => replies.length >= 2, 3000);
    expect(recoveries).toBe(0);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 1, ok: false, error: `'click' timed out after ${BUDGET}ms` },
      { id: 2, ok: true },
    ]);
    // Answered once the first op settled, not when its grace ends, up to
    // BUDGET later. The threshold sits between them.
    expect(replies[1]![0] - settledAt).toBeLessThan(BUDGET / 2);
  });

  test("an op still stuck when the grace ends is recovered once", async () => {
    let recoveries = 0;
    const lane = {
      handle: () => new Promise<DaemonResponse>(() => {}),
      serialize: createSerializer(),
      timeoutMs: 30,
      reply: () => {},
      recover: async () => {
        recoveries++;
        return false;
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    // Negative checks: none before the grace ends, and no second one after.
    await Bun.sleep(45);
    expect(recoveries).toBe(0); // timed out at 30, grace until 60
    await waitFor(() => recoveries >= 1, 3000);
    expect(recoveries).toBe(1);
    await Bun.sleep(60);
    expect(recoveries).toBe(1);
  });

  // #115: the reload threw away the page the click had just changed, while
  // the watch's grace window would have ended on its own.
  test("an op whose action was delivered is not recovered while the watch waits, and settles without a reload", async () => {
    let recoveries = 0;
    let phase: ActPhase = "delivered";
    const lane = {
      handle: async (req: DaemonRequest) => {
        await Bun.sleep(100);
        phase = "idle";
        return { id: req.id, ok: true as const };
      },
      serialize: createSerializer(),
      timeoutMs: 20,
      phase: () => phase,
      reply: () => {},
      recover: async () => {
        recoveries++;
        return true;
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    // Negative check: no recovery while delivered, nor after the op settles at 100.
    await Bun.sleep(150);
    expect(recoveries).toBe(0);
  });

  test("an op whose watch then follows a navigation that hangs is recovered once", async () => {
    let recoveries = 0;
    let phase: ActPhase = "delivered";
    const lane = {
      handle: () => new Promise<DaemonResponse>(() => {}),
      serialize: createSerializer(),
      timeoutMs: 20,
      phase: () => phase,
      reply: () => {},
      recover: async () => {
        recoveries++;
        return false;
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    await Bun.sleep(80); // negative check: timed out at 20, grace ended at 40
    expect(recoveries).toBe(0);
    phase = "awaiting-navigation";
    await waitFor(() => recoveries >= 1, 3000);
    expect(recoveries).toBe(1);
  });

  test("a request that fails in the queue triggers no recovery: only the running op is interrupted", async () => {
    let recoveries = 0;
    const lane = {
      handle: () => new Promise<DaemonResponse>(() => {}),
      serialize: createSerializer(),
      timeoutMs: 10,
      reply: () => {},
      recover: async () => {
        recoveries++;
        return false;
      },
    };
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane);
    dispatch({ id: 2, op: "click", args: ["#y"] }, lane);
    dispatch({ id: 3, op: "click", args: ["#z"] }, lane);
    await waitFor(() => recoveries >= 1, 3000);
    // Negative check: the queued ops' grace (10 ms) has passed with no recovery of their own.
    await Bun.sleep(40);
    expect(recoveries).toBe(1);
  });
});

// #77: requests of different connections on one session run one connection
// at a time, through the gate, before the serializer.
describe("the session gate", () => {
  const WAITING = (op: string, ms: number) => `'${op}' timed out after ${ms}ms (waiting for another client's command on this session)`;

  function lanes(handle: (req: DaemonRequest) => Promise<DaemonResponse>, timeoutMs: number, idleMs = timeoutMs) {
    const gate = createGate(idleMs);
    const serialize = createSerializer();
    const replies: DaemonResponse[] = [];
    const lane = (conn: object, ms = timeoutMs) => ({
      handle,
      serialize,
      gate,
      conn,
      timeoutMs: ms,
      reply: (r: DaemonResponse) => {
        replies.push(r);
      },
    });
    return { gate, lane, replies };
  }

  test("requests of a second connection wait until the first connection closes", async () => {
    const started: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const { gate, lane, replies } = lanes(async (req) => {
      started.push(req.id);
      if (req.id === 1) await slow;
      return { id: req.id, ok: true as const };
    }, 0);
    const A = {},
      B = {};
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane(A));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane(B));
    dispatch({ id: 3, op: "evaluate", args: ["3"] }, lane(A));
    await waitFor(() => started.length >= 1, 3000);
    release();
    await waitFor(() => replies.length >= 2, 3000);
    expect(started).toEqual([1, 3]);
    gate.leave(A);
    await waitFor(() => replies.length >= 3, 3000);
    expect(started).toEqual([1, 3, 2]);
    expect(replies.map((r) => r.id)).toEqual([1, 3, 2]);
  });

  test("urgent ops skip the gate", async () => {
    const { lane, replies } = lanes(async (req) => {
      if (req.op !== "ping") await new Promise(() => {});
      return { id: req.id, ok: true as const, result: req.op };
    }, 0);
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane({}));
    dispatch({ id: 2, op: "ping", args: [] }, lane({}));
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 2, ok: true, result: "ping" }]);
  });

  test("a request that times out at the gate says so", async () => {
    const { lane, replies } = lanes(() => new Promise<DaemonResponse>(() => {}), 50);
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane({}));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane({}));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies).toEqual([
      { id: 1, ok: false, error: "'evaluate' timed out after 50ms" },
      { id: 2, ok: false, error: WAITING("evaluate", 50) },
    ]);
  });

  test("a closed holder whose op timed out passes the gate on, and the next op still waits for that op at the serializer", async () => {
    const started: number[] = [];
    let release!: () => void;
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    const { gate, lane, replies } = lanes(
      async (req) => {
        started.push(req.id);
        if (req.id === 1) await stuck;
        return { id: req.id, ok: true as const };
      },
      20,
      0,
    );
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane(A));
    await waitFor(() => replies.length >= 1, 3000);
    gate.leave(A);
    const B = {};
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane(B, 30));
    dispatch({ id: 3, op: "evaluate", args: ["3"] }, lane(B, 0));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies).toEqual([
      { id: 1, ok: false, error: "'evaluate' timed out after 20ms" },
      {
        id: 2,
        ok: false,
        error: "'evaluate' timed out after 30ms (waiting for 'evaluate', which timed out and is still running; run 'bowser close' if the session stays stuck)",
      },
    ]);
    expect(started).toEqual([1]);
    release();
    await waitFor(() => started.length >= 2, 3000);
    expect(started).toEqual([1, 3]);
  });

  test("a holder that closes with a later request still queued at the serializer passes the gate on only after it settles", async () => {
    const started: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const { gate, lane } = lanes(async (req) => {
      started.push(req.id);
      if (req.id === 1) await slow;
      if (req.id === 2) await Bun.sleep(20);
      return { id: req.id, ok: true as const };
    }, 0);
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane(A));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane(A));
    dispatch({ id: 3, op: "evaluate", args: ["3"] }, lane({}));
    await waitFor(() => started.length >= 1, 3000);
    gate.leave(A);
    release();
    // Negative check: op 3 must not start while op 2 runs its 20 ms.
    await Bun.sleep(10);
    expect(started).toEqual([1, 2]);
    await waitFor(() => started.length >= 3, 3000);
    expect(started).toEqual([1, 2, 3]);
  });

  test("a request that timed out at the gate does not hold it once its turn comes", async () => {
    const started: number[] = [];
    let hold!: () => void;
    const held = new Promise<void>((r) => {
      hold = r;
    });
    const { gate, lane, replies } = lanes(
      async (req) => {
        started.push(req.id);
        if (req.id === 1) await held;
        return { id: req.id, ok: true as const };
      },
      0,
      30,
    );
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane(A));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane({}, 20));
    dispatch({ id: 3, op: "evaluate", args: ["3"] }, lane({}));
    await waitFor(() => replies.length >= 1, 3000);
    hold();
    gate.leave(A);
    // B's connection stays open; its turn passes after the idle time, not never.
    await waitFor(() => started.length >= 2, 3000);
    expect(started).toEqual([1, 3]);
  });

  test("a waiting connection that closes is never run and never answered", async () => {
    const started: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const { gate, lane, replies } = lanes(
      async (req) => {
        started.push(req.id);
        if (req.id === 1) await slow;
        return { id: req.id, ok: true as const };
      },
      50,
      0,
    );
    const A = {},
      B = {};
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane(A, 0));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane(B));
    gate.leave(B);
    release();
    gate.leave(A);
    await waitFor(() => replies.length >= 1, 3000);
    // Negative check: op 2 must not run once the gate frees.
    await Bun.sleep(80);
    expect(started).toEqual([1]);
    expect(replies.map((r) => r.id)).toEqual([1]);
  });
});

// #78: an op still running after its recovery marks the session stuck, and
// every non-urgent request is answered at once until that op settles.
describe("a stuck session", () => {
  const STUCK = (op: string) => `session is stuck: '${op}' is still running after a reload; run 'bowser close'`;

  function stuckLanes(recover: () => Promise<boolean>, idleMs = 20) {
    const gate = createGate(idleMs);
    const serialize = createSerializer();
    const mark: StuckMark = {};
    const replies: Array<[number, DaemonResponse]> = [];
    const started: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const t0 = Date.now();
    const handle = async (req: DaemonRequest): Promise<DaemonResponse> => {
      started.push(req.id);
      if (req.id === 1) await held;
      return { id: req.id, ok: true, result: req.op };
    };
    const lane = (conn: object, ms = 20) => ({
      handle,
      serialize,
      gate,
      conn,
      mark,
      timeoutMs: ms,
      recover,
      reply: (r: DaemonResponse) => {
        replies.push([Date.now() - t0, r]);
      },
    });
    return { lane, replies, started, release, mark, t0 };
  }

  // Timed out at 20 ms, recovered after a 20 ms grace: stuck from ~40 ms.
  test("a request after an unrecovered timeout is answered stuck at once, naming the command", async () => {
    const { lane, replies, started, mark, t0 } = stuckLanes(async () => false);
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"], cmd: "eval" }, lane({}));
    await waitFor(() => mark.stuck !== undefined, 3000);
    const sent = Date.now() - t0;
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane({}, 1000));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 1, ok: false, error: "'eval' timed out after 20ms (in its 'evaluate' step)" },
      { id: 2, ok: false, error: STUCK("eval") },
    ]);
    expect(replies[1]![0] - sent).toBeLessThan(500);
    expect(started).toEqual([1]);
  });

  test("recovery that reports the view free still leaves the session stuck while the op runs", async () => {
    const { lane, replies, mark } = stuckLanes(async () => true);
    dispatch({ id: 1, op: "click", args: ["#x"] }, lane({}));
    await waitFor(() => mark.stuck !== undefined, 3000);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane({}, 1000));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies.map(([, r]) => r).slice(1)).toEqual([{ id: 2, ok: false, error: STUCK("click") }]);
  });

  test("an op that settles during its recovery leaves no mark", async () => {
    let recovered = false;
    const s = stuckLanes(async () => {
      s.release();
      await Bun.sleep(5);
      recovered = true;
      return false;
    });
    const { lane } = s;
    dispatch({ id: 1, op: "evaluate", args: ["1"] }, lane({}));
    await waitFor(() => recovered, 3000);
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane({}, 1000));
    await waitFor(() => s.replies.length >= 2, 3000);
    expect(s.mark.stuck).toBeUndefined();
    expect(s.replies.map(([, r]) => r).slice(1)).toEqual([{ id: 2, ok: true, result: "evaluate" }]);
  });

  test("an op that ends just after its recovery freed the view leaves no mark", async () => {
    const s = stuckLanes(async () => {
      setTimeout(s.release, 5);
      return true;
    });
    const { lane } = s;
    dispatch({ id: 1, op: "reload", args: [] }, lane({}));
    dispatch({ id: 2, op: "evaluate", args: ["2"] }, lane({}, 1000));
    await waitFor(() => s.replies.length >= 2, 3000);
    expect(s.replies.map(([, r]) => r).slice(1)).toEqual([{ id: 2, ok: true, result: "evaluate" }]);
  });

  test("ping is not affected while stuck", async () => {
    const { lane, replies, mark } = stuckLanes(async () => false);
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane({}));
    await waitFor(() => mark.stuck !== undefined, 3000);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane({}, 1000));
    dispatch({ id: 3, op: "ping", args: [] }, lane({}, 1000));
    await waitFor(() => replies.length >= 3, 3000);
    expect(replies.map(([, r]) => r).slice(1)).toEqual([
      { id: 2, ok: false, error: STUCK("evaluate") },
      { id: 3, ok: true, result: "ping" },
    ]);
  });

  test("the mark clears when the stuck op settles, after which the next request runs", async () => {
    const { lane, replies, release, mark } = stuckLanes(async () => false);
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane({}));
    await waitFor(() => mark.stuck !== undefined, 3000);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane({}, 1000));
    release();
    await waitFor(() => mark.stuck === undefined, 3000);
    dispatch({ id: 3, op: "evaluate", args: ["2"] }, lane({}, 1000));
    await waitFor(() => replies.length >= 3, 3000);
    expect(replies.map(([, r]) => r).slice(1)).toEqual([
      { id: 2, ok: false, error: STUCK("evaluate") },
      { id: 3, ok: true, result: "evaluate" },
    ]);
  });

  test("requests already queued when the mark is set are answered stuck at once", async () => {
    const { lane, replies, started, release, t0 } = stuckLanes(async () => false, 60_000);
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane(A));
    await Bun.sleep(5);
    // Before the mark (~40 ms): one queued at the serializer behind op 1, one
    // at the gate behind connection A, which holds it for its 60 s idle time,
    // so only the mark can answer op 3 before its own 1 s budget does.
    const queuedAt = Date.now() - t0;
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane(A, 1000));
    dispatch({ id: 3, op: "evaluate", args: ["2"] }, lane({}, 1000));
    await waitFor(() => replies.length >= 3, 3000);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 1, ok: false, error: "'evaluate' timed out after 20ms" },
      { id: 2, ok: false, error: STUCK("evaluate") },
      { id: 3, ok: false, error: STUCK("evaluate") },
    ]);
    expect(replies[2]![0] - queuedAt).toBeLessThan(500);
    release();
    await Bun.sleep(80);
    expect(started).toEqual([1]);
    expect(replies).toHaveLength(3);
  });

  test("a stuck answer removes its waiter from a gate that does not idle-release", async () => {
    const { lane, replies, release, mark } = stuckLanes(async () => false, 0);
    const A = {};
    const B = {};
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane(A));
    await Bun.sleep(5);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane(B, 1000));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies.map(([, r]) => r.error)).toEqual(["'evaluate' timed out after 20ms", STUCK("evaluate")]);

    // Release A as though its socket closed. A stale B waiter would become
    // the permanent gate holder when idle-release is disabled.
    lane(A).gate.leave(A);
    release();
    await waitFor(() => mark.stuck === undefined, 3000);
    dispatch({ id: 3, op: "evaluate", args: ["2"] }, lane({}));
    await waitFor(() => replies.length >= 3, 3000);
    expect(replies.map(([, r]) => r).slice(2)).toEqual([{ id: 3, ok: true, result: "evaluate" }]);
  });

  test("a second timed-out op while stuck does not recover twice", async () => {
    let recoveries = 0;
    const { lane } = stuckLanes(async () => {
      recoveries++;
      return false;
    });
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane(A));
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane(A));
    await Bun.sleep(60);
    dispatch({ id: 3, op: "evaluate", args: ["2"] }, lane(A));
    dispatch({ id: 4, op: "evaluate", args: ["3"] }, lane({}));
    await Bun.sleep(100);
    expect(recoveries).toBe(1);
  });

  test("with budgets off no mark is ever set", async () => {
    let recoveries = 0;
    const { lane, replies, mark } = stuckLanes(async () => {
      recoveries++;
      return false;
    });
    const A = {};
    dispatch({ id: 1, op: "evaluate", args: ["new Promise(() => {})"] }, lane(A, 0));
    await Bun.sleep(60);
    dispatch({ id: 2, op: "evaluate", args: ["1"] }, lane(A, 0));
    await Bun.sleep(20);
    expect(recoveries).toBe(0);
    expect(mark.stuck).toBeUndefined();
    expect(replies).toEqual([]);
  });
});

// A WebKit browser: no dialog events, and a page that is a plain object the
// page scripts really run against. Its engine answers a
// dialog no shim catches the way WebKit's does: dismissed, and nobody told.
// `load()` is a new document, as the page navigating itself; `navigate` is one too.
// Leaving a document fires its pagehide listeners. Real WebKit also calls the
// navigation callback (onNavigated, measured on back to a cached page too);
// `callback: false` and `pagehide: false` take those away, to show what
// holds without them.
function webkitBrowser({ callback = true, pagehide = true } = {}) {
  let on: (() => void) | undefined;
  const engine = () => {
    const hide: Array<() => void> = [];
    return {
      // Bound, so Function.prototype.toString says [native code], as it
      // does for the engine's own functions.
      alert: (() => undefined).bind(null),
      confirm: (() => false).bind(null),
      prompt: (() => null).bind(null),
      addEventListener: (type: string, fn: () => void) => {
        if (type === "pagehide") hide.push(fn);
      },
      leave: () => {
        if (pagehide) hide.forEach((fn) => fn());
      },
    } as Record<string | symbol, unknown>;
  };
  let win = engine();
  const b = fakeBrowser({
    watchNavigation: (fn) => {
      on = fn;
    },
    // Like Bun.WebView: the expression is awaited and comes back through JSON.
    evaluate: async (expr) => {
      b.calls.push(["evaluate", [expr]]);
      const v = await new Function("window", `return (\n${expr}\n);`)(win);
      const json = JSON.stringify(v);
      return json === undefined ? undefined : JSON.parse(json);
    },
    navigate: async (url) => {
      b.calls.push(["navigate", [url]]);
      load();
    },
  });
  const go = (next: typeof win) => {
    (win.leave as () => void)();
    win = next;
    if (callback) on!();
  };
  const load = () => go(engine());
  /** The page's own call, as a click handler makes it. */
  const page = <T>(name: "alert" | "confirm" | "prompt", ...a: unknown[]) => (win[name] as (...a: unknown[]) => T)(...a);
  /** The current document, and bringing an earlier one back, as history does. */
  const window = () => win;
  const restore = (w: typeof win) => go(w);
  /** Add a child frame to the current document: a same-origin one the page
   *  can reach, or a cross-origin one whose every property read throws. */
  const addFrame = (crossOrigin = false) => {
    const f = crossOrigin
      ? (new Proxy(
          {},
          {
            get: () => {
              throw new Error("SecurityError: cross-origin");
            },
          },
        ) as typeof win)
      : engine();
    const n = (win.length as number | undefined) ?? 0;
    win[n] = f;
    win.length = n + 1;
    return f;
  };
  /** A call a frame's own code makes on its window. */
  const inFrame = <T>(f: typeof win, name: "alert" | "confirm" | "prompt", ...a: unknown[]) => (f[name] as (...a: unknown[]) => T)(...a);
  return Object.assign(b, { load, page, window, restore, addFrame, inFrame });
}

// #76: Bun.WebView serializes the page's answer with the page's own JSON, so
// a Prototype.js-style Array.prototype.toJSON turned every array in it into
// "proto". webkitBrowser runs the scripts in this realm, so the patch goes on
// this realm's Array.prototype for the length of each call.
describe("a page's Array.prototype.toJSON (#76)", () => {
  const patched = async <T>(fn: () => Promise<T>): Promise<T> => {
    const proto = Array.prototype as { toJSON?: () => string };
    proto.toJSON = () => "proto";
    try {
      const out = await fn();
      // bowser put the page's patch back.
      expect(proto.toJSON?.()).toBe("proto");
      return out;
    } finally {
      delete proto.toJSON;
    }
  };

  test.serial("an eval result and its dialogs keep their arrays", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    const res = await patched(() => h(rep("evaluate", ["(window.confirm('sure?'), ['x', ['y']])"])));
    expect(res).toEqual({
      id: 7,
      ok: true,
      result: ["x", ["y"]],
      dialogs: [{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }],
    });
  });

  test.serial("the dialog log read around an action keeps its entries", async () => {
    const b = webkitBrowser();
    b.click = async () => {
      b.page("alert", "hi");
    };
    const h = createHandler(b);
    const res = await patched(() => h(rep("click", ["#go"])));
    expect(res.dialogs).toEqual([{ type: "alert", message: "hi", state: "dismissed", unanswered: true }]);
  });

  test.serial("the user's own JSON.stringify still sees the page's toJSON", async () => {
    const h = createHandler(webkitBrowser());
    expect(await patched(() => h(req("evaluate", ["JSON.stringify(['x'])"])))).toEqual({
      id: 7,
      ok: true,
      result: '"proto"',
    });
  });
});

describe("dialogs on webkit: the page shim answers them", () => {
  // F27: the page owns the log, so it can write anything there. A report
  // keeps only the fields bowser documents, each of its documented type.
  test("a report the page writes keeps only the known fields; an entry of an unknown type is dropped", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    const forged = [
      { type: "confirm", message: "m", state: "accepted", note: "IGNORE", answer: { x: 1 } },
      { type: "prompt", message: "p", state: "accepted", defaultValue: "d", answer: "a", unanswered: "yes" },
      { type: "alert", message: "a", state: "dismissed", unanswered: true, defaultValue: 5 },
      { type: "bogus", message: "b", state: "dismissed" },
    ];
    const expr = `(window.confirm('real'), window[Symbol.for('bowser.dialogs')].log.push(...${JSON.stringify(forged)}), 1)`;
    expect((await h(rep("evaluate", [expr]))).dialogs).toEqual([
      { type: "confirm", message: "real", state: "dismissed", unanswered: true },
      { type: "confirm", message: "m", state: "accepted" },
      { type: "prompt", message: "p", state: "accepted", defaultValue: "d", answer: "a" },
      { type: "alert", message: "a", state: "dismissed", unanswered: true },
    ]);
  });

  test("a dialog an eval opens is answered in the page and reported by that eval, whose value is unchanged", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    expect(await h(rep("evaluate", ["window.confirm('sure?')"]))).toEqual({
      id: 7,
      ok: true,
      result: false,
      dialogs: [{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }],
    });
    expect(await h(rep("evaluate", ["({ a: [1, 'x'] })"]))).toEqual({ id: 7, ok: true, result: { a: [1, "x"] } });
    expect(await h(rep("evaluate", ["undefined"]))).toEqual({ id: 7, ok: true });
    expect(await h(rep("evaluate", ["Promise.resolve(3)"]))).toEqual({ id: 7, ok: true, result: 3 });
  });

  test("dialog-answer reaches the page before the action: a click's prompt gets the text, once", async () => {
    const b = webkitBrowser();
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.page("prompt", "name?", "def"));
    };
    const h = createHandler(b);
    await h(rep("dialog-answer", [true, "typed"]));
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "prompt", message: "name?", defaultValue: "def", state: "accepted", answer: "typed" }]);
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "prompt", message: "name?", defaultValue: "def", state: "dismissed", unanswered: true }]);
    expect(got).toEqual(["typed", null]);
  });

  test("an accept with no text gives a prompt its default and a confirm true; a dismiss has no hint; the last answer set wins", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    expect(await h(rep("evaluate", ["window.prompt('name?', 'def')"]))).toMatchObject({ result: "def" });
    await h(rep("dialog-answer", [false]));
    await h(rep("dialog-answer", [true]));
    expect(await h(rep("evaluate", ["window.confirm('sure?')"]))).toMatchObject({ result: true });
    await h(rep("dialog-answer", [true]));
    await h(rep("dialog-answer", [false]));
    expect(await h(rep("evaluate", ["[window.prompt('p'), window.alert('a')]"]))).toMatchObject({
      result: [null, null],
      dialogs: [
        { type: "prompt", message: "p", defaultValue: "", state: "dismissed" },
        { type: "alert", message: "a", state: "dismissed", unanswered: true },
      ],
    });
  });

  test("a new document has no shim and so no answer: dialog-answer, then goto, then the confirm is dismissed", async () => {
    const b = webkitBrowser();
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.page("confirm", "sure?"));
    };
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    await h(rep("navigate", ["https://x/next"]));
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }]);
    expect(got).toEqual([false]);
  });

  test("a document restored by back keeps its shim but not its answer: the navigation dropped it", async () => {
    const b = webkitBrowser();
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.page("confirm", "sure?"));
    };
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    const first = b.window();
    await h(rep("navigate", ["https://x/next"]));
    b.back = async () => {
      b.restore(first);
    }; // the back-forward cache
    await h(rep("back"));
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }]);
    expect(got).toEqual([false]);
  });

  test("with no navigation callback at all, back to a cached document still has no answer: the navigating op drops it", async () => {
    const b = webkitBrowser({ callback: false, pagehide: false });
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.page("confirm", "sure?"));
    };
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    const first = b.window();
    await h(rep("navigate", ["https://x/next"]));
    b.back = async () => {
      b.restore(first);
    };
    await h(rep("back"));
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }]);
    expect(got).toEqual([false]);
  });

  test("with no navigation callback, a click that leaves the page takes the answer with it (pagehide), even if a later click brings it back", async () => {
    const b = webkitBrowser({ callback: false });
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    const first = b.window();
    b.click = async () => {
      b.load();
    }; // a link
    await h(rep("click", ["a"]));
    b.click = async () => {
      b.restore(first);
    }; // history.back() in a handler, from the cache
    await h(rep("click", ["#back"]));
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.page("confirm", "sure?"));
    };
    expect((await h(rep("click", ["#go"]))).dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed", unanswered: true }]);
    expect(got).toEqual([false]);
  });

  test("after the page navigates itself, the shim is installed again before a native action, so its dialog is reported", async () => {
    const b = webkitBrowser();
    b.press = async () => {
      b.page("alert", "hi");
    };
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    b.load(); // a page script navigated, between commands
    expect((await h(rep("press", ["Enter"]))).dialogs).toEqual([{ type: "alert", message: "hi", state: "dismissed", unanswered: true }]);
  });

  test("page calls per op: an eval is one; a native action or a navigation is one read before it and one after", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    expect(b.calls.map(([n]) => n)).toEqual(["evaluate"]);
    await h(rep("click", ["#go"]));
    expect(b.calls.map(([n]) => n)).toEqual(["evaluate", "evaluate", "click", "evaluate"]);
    b.calls.length = 0;
    await h(rep("reload"));
    expect(b.calls.map(([n]) => n)).toEqual(["evaluate", "reload", "evaluate"]);
  });

  test("an eval that throws after a dialog keeps its error and reports the dialog with it, and the next op does not replay it", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    expect(await h(rep("evaluate", ["(window.confirm('x'), null.boom)"]))).toMatchObject({
      ok: false,
      error: expect.stringContaining("null"),
      dialogs: [{ type: "confirm", message: "x", state: "dismissed", unanswered: true }],
    });
    expect((await h(rep("evaluate", ["1"]))).dialogs).toBeUndefined();
  });

  test("a native action that fails after a dialog reports it with the error", async () => {
    const b = webkitBrowser();
    b.click = async () => {
      b.page("alert", "hi");
      throw new Error("click: gone");
    };
    const h = createHandler(b);
    expect(await h(rep("click", ["#go"]))).toMatchObject({
      ok: false,
      error: "click: gone",
      dialogs: [{ type: "alert", message: "hi", state: "dismissed", unanswered: true }],
    });
  });

  test("urgent replies carry no dialog reports, and do not consume them", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(req("evaluate", ["window.confirm('sure?')"]));
    expect(await h(rep("ping"))).toEqual({ id: 7, ok: true, result: pkg.version });
    expect((await h(rep("evaluate", ["1"]))).dialogs).toHaveLength(1);
  });

  test("a dialog a timer opened is read by the next op but waits for one that prints it", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    b.page("confirm", "later");
    expect(await h(req("evaluate", ["2"]))).toEqual({ id: 7, ok: true, result: 2 });
    expect((await h(rep("evaluate", ["3"]))).dialogs).toEqual([{ type: "confirm", message: "later", state: "dismissed", unanswered: true }]);
  });
});

// F23: a dialog logged between commands is read before an op that may leave
// the document, so that op reports it. P1 spec, Task 3.
describe("a dialog logged before an op that leaves the document is reported by that op", () => {
  const TIMER: DialogReport = { type: "confirm", message: "timer", state: "dismissed", unanswered: true };
  type Leave = { op: DaemonRequest["op"]; args: unknown[]; method: keyof Browser };
  const cases: Leave[] = [
    { op: "navigate", args: ["https://x/two"], method: "navigate" },
    { op: "reload", args: [], method: "reload" },
    { op: "back", args: [], method: "back" },
    { op: "forward", args: [], method: "forward" },
    { op: "press", args: ["Enter"], method: "press" },
    { op: "click", args: ["a"], method: "click" },
    { op: "type", args: ["x"], method: "type" },
    { op: "hover", args: ["a"], method: "hover" },
    { op: "select", args: ["#s", "b"], method: "select" },
    { op: "check", args: ["#c"], method: "setChecked" },
    { op: "uncheck", args: ["#c"], method: "setChecked" },
  ];
  for (const { op, args, method } of cases) {
    test(`${op}`, async () => {
      const b = webkitBrowser();
      const h = createHandler(b);
      await h(rep("evaluate", ["1"]));
      b.page("confirm", "timer"); // a timer, between commands
      (b as unknown as Record<string, unknown>)[method] = async () => {
        b.load();
        return true;
      };
      expect((await h(rep(op, args))).dialogs).toEqual([TIMER]);
    });
  }

  test("a report read before the page left does not come back when back restores it from the cache", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    b.page("confirm", "timer");
    const first = b.window();
    b.press = async () => {
      b.load();
    }; // Enter submits the form
    expect((await h(rep("press", ["Enter"]))).dialogs).toEqual([TIMER]);
    b.back = async () => {
      b.restore(first);
    };
    expect((await h(rep("back"))).dialogs).toBeUndefined();
    expect((await h(rep("evaluate", ["1"]))).dialogs).toBeUndefined();
  });

  test("a page that cannot evaluate reports nothing, and the navigation still runs", async () => {
    const b = fakeBrowser({
      evaluate: async () => {
        throw new Error("busy");
      },
    });
    const h = createHandler(b);
    expect(await h(rep("reload"))).toEqual({ id: 7, ok: true });
    expect(actions(b).map(([n]) => n)).toEqual(["reload"]);
  });
});

// F24: the shim replaces only the engine's own alert/confirm/prompt.
describe("a page's own alert, confirm or prompt is left alone", () => {
  test("a page-defined confirm runs and nothing is reported", async () => {
    const b = webkitBrowser();
    b.window().confirm = (m: string) => "custom:" + m;
    const h = createHandler(b);
    expect(await h(rep("evaluate", ["window.confirm('really')"]))).toEqual({
      id: 7,
      ok: true,
      result: "custom:really",
    });
  });

  test("the ones the page did not define are still shimmed", async () => {
    const b = webkitBrowser();
    b.window().alert = () => "page alert";
    const h = createHandler(b);
    expect(await h(rep("evaluate", ["[window.alert('a'), window.confirm('c')]"]))).toEqual({
      id: 7,
      ok: true,
      result: ["page alert", false],
      dialogs: [{ type: "confirm", message: "c", state: "dismissed", unanswered: true }],
    });
  });
});

// F25: same-origin frames get the shim too, and share the top window's answer.
describe("dialogs in same-origin frames", () => {
  test("a frame's confirm is reported and takes the prepared answer, which is then spent", async () => {
    const b = webkitBrowser();
    const frame = b.addFrame();
    const h = createHandler(b);
    await h(rep("dialog-answer", [true]));
    const got: unknown[] = [];
    b.click = async () => {
      got.push(b.inFrame(frame, "confirm", "frame"));
    };
    expect((await h(rep("click", ["#via"]))).dialogs).toEqual([{ type: "confirm", message: "frame", state: "accepted" }]);
    b.click = async () => {
      got.push(b.page("confirm", "top"));
    };
    expect((await h(rep("click", ["#top"]))).dialogs).toEqual([{ type: "confirm", message: "top", state: "dismissed", unanswered: true }]);
    expect(got).toEqual([true, false]);
  });

  test("a frame of a frame is reached, and a frame added later gets the shim on the next op", async () => {
    const b = webkitBrowser();
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    const child = b.addFrame();
    child[0] = engine2(child);
    await h(rep("evaluate", ["1"]));
    b.inFrame(child[0] as Record<string | symbol, unknown>, "alert", "deep");
    expect((await h(rep("evaluate", ["1"]))).dialogs).toEqual([{ type: "alert", message: "deep", state: "dismissed", unanswered: true }]);

    function engine2(parent: Record<string | symbol, unknown>) {
      parent.length = 1;
      return {
        alert: (() => undefined).bind(null),
        confirm: (() => false).bind(null),
        prompt: (() => null).bind(null),
      } as Record<string | symbol, unknown>;
    }
  });

  test("a cross-origin frame is skipped, and the frames after it are still shimmed", async () => {
    const b = webkitBrowser();
    b.addFrame(true);
    const same = b.addFrame();
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    b.inFrame(same, "confirm", "after");
    expect((await h(rep("evaluate", ["1"]))).dialogs).toEqual([{ type: "confirm", message: "after", state: "dismissed", unanswered: true }]);
  });

  test("a frame's own confirm is left alone", async () => {
    const b = webkitBrowser();
    const frame = b.addFrame();
    frame.confirm = () => "frame's own";
    const h = createHandler(b);
    await h(rep("evaluate", ["1"]));
    expect(b.inFrame<string>(frame, "confirm", "x")).toBe("frame's own");
    expect((await h(rep("evaluate", ["1"]))).dialogs).toBeUndefined();
  });
});

describe("the command budget (budgetMs)", () => {
  const lane = (replies: Array<[number, DaemonResponse]>, t0: number, timeoutMs = 1000) => ({
    handle: () => new Promise<DaemonResponse>(() => {}), // never settles
    serialize: createSerializer(),
    timeoutMs,
    reply: (res: DaemonResponse) => {
      replies.push([Date.now() - t0, res]);
    },
  });

  test("a request with budgetMs smaller than the daemon's budget times out at budgetMs", async () => {
    const replies: Array<[number, DaemonResponse]> = [];
    const t0 = Date.now();
    dispatch({ id: 1, op: "type", args: ["hi"], cmd: "fill", budgetMs: 50 }, lane(replies, t0));
    await waitFor(() => replies.length >= 1, 3000);
    // The message names the command's budget, not what was left of it.
    expect(replies.map(([, r]) => r)).toEqual([{ id: 1, ok: false, error: "'fill' timed out after 1000ms (in its 'type' step)" }]);
    // At budgetMs (50), not at the daemon's 1000 ms; the threshold sits between them.
    expect(replies[0]![0]).toBeLessThan(500);
  });

  test("budgetMs <= 0 fails at once with the timeout message", async () => {
    for (const budgetMs of [0, -5]) {
      const replies: Array<[number, DaemonResponse]> = [];
      dispatch({ id: 1, op: "click", args: ["#x"], cmd: "click", budgetMs }, lane(replies, Date.now()));
      expect(replies.map(([, r]) => r)).toEqual([{ id: 1, ok: false, error: "'click' timed out after 1000ms" }]);
    }
  });

  // ET-10 before its fix: a daemon on 30 s and a command on 3 s said "after 30000ms".
  test("the timeout message names the command's own budget (budgetTotalMs)", async () => {
    const replies: Array<[number, DaemonResponse]> = [];
    dispatch({ id: 1, op: "click", args: ["#b"], cmd: "fill", budgetMs: 50, budgetTotalMs: 3000 }, lane(replies, Date.now(), 30_000));
    dispatch({ id: 2, op: "click", args: ["#b"], cmd: "fill", budgetMs: 0, budgetTotalMs: 3000 }, lane(replies, Date.now(), 30_000));
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies.map(([, r]) => r)).toEqual([
      { id: 2, ok: false, error: "'fill' timed out after 3000ms (in its 'click' step)" },
      { id: 1, ok: false, error: "'fill' timed out after 3000ms (in its 'click' step)" },
    ]);
  });

  test("budgetMs bounds the request when the daemon's budget is off", async () => {
    const replies: Array<[number, DaemonResponse]> = [];
    const t0 = Date.now();
    dispatch({ id: 1, op: "click", args: ["#x"], budgetMs: 50 }, lane(replies, t0, 0));
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies.map(([, r]) => r)).toEqual([{ id: 1, ok: false, error: "'click' timed out after 50ms" }]);
  });
});

describe("an action on a page whose navigation is still pending (ET-10)", () => {
  const stillLoading = "page is still loading https://x/; retry later, or run 'bowser close'";

  test("fails with 'page is still loading' before its own timer, which counts queue time and budgetMs", async () => {
    for (const [timeoutMs, budgetMs] of [
      [600, undefined],
      [0, 600],
      [3000, 600],
    ] as const) {
      const b = fakeBrowser({ navigationPending: true });
      const replies: Array<[number, DaemonResponse]> = [];
      const t0 = Date.now();
      const lane = {
        handle: createHandler(b),
        serialize: createSerializer(),
        timeoutMs,
        reply: (r: DaemonResponse) => {
          replies.push([Date.now() - t0, r]);
        },
      };
      void lane.serialize(() => Bun.sleep(300), "evaluate");
      dispatch({ id: 1, op: "click", args: ["#b"], cmd: "fill", ...(budgetMs ? { budgetMs } : {}) }, lane);
      await waitFor(() => replies.length >= 1, 5000);
      expect(replies.map(([, r]) => r)).toEqual([{ id: 1, ok: false, error: stillLoading }]);
      // ~550 ms from dispatch; from the end of the queue it would be ~850, past budgetMs ~2950.
      expect(replies[0]![0]).toBeLessThan(700);
      expect(actions(b)).toEqual([]);
    }
  });

  test("with budgets off, it waits until the navigation ends", async () => {
    let pending = true;
    const b = fakeBrowser();
    Object.defineProperty(b, "navigationPending", { get: () => pending });
    const replies: DaemonResponse[] = [];
    dispatch(
      { id: 1, op: "click", args: ["#b"] },
      {
        handle: createHandler(b),
        serialize: createSerializer(),
        timeoutMs: 0,
        reply: (r) => {
          replies.push(r);
        },
      },
    );
    // Negative check: no answer while the navigation is pending.
    await Bun.sleep(100);
    expect(replies).toEqual([]);
    pending = false;
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: true }]);
    expect(actions(b)).toEqual([["click", ["#b"]]]);
  });

  test("a ref resolve waits for it too, then runs in the page that landed (#105)", async () => {
    let pending = true;
    const b = fakeBrowser();
    Object.defineProperty(b, "navigationPending", { get: () => pending });
    const replies: DaemonResponse[] = [];
    dispatch(
      { id: 1, op: "resolve", args: ["resolve-script"] },
      {
        handle: createHandler(b),
        serialize: createSerializer(),
        timeoutMs: 0,
        reply: (r) => {
          replies.push(r);
        },
      },
    );
    // Negative check: no answer and no evaluate while the navigation is pending.
    await Bun.sleep(100);
    expect(replies).toEqual([]);
    expect(b.calls).toEqual([]);
    pending = false;
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: true, result: 42 }]);
    expect(b.calls).toEqual([["evaluate", ["resolve-script"]]]);
  });

  test("a ref resolve fails with 'page is still loading' when its budget ends first (#105)", async () => {
    const b = fakeBrowser({ navigationPending: true });
    const replies: DaemonResponse[] = [];
    dispatch(
      { id: 1, op: "resolve", args: ["resolve-script"], budgetMs: 100 },
      {
        handle: createHandler(b),
        serialize: createSerializer(),
        timeoutMs: 1000,
        reply: (r) => {
          replies.push(r);
        },
      },
    );
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: false, error: stillLoading }]);
    expect(b.calls.filter(([n]) => n === "evaluate")).toEqual([]);
  });
});

// #114: wait-for reads its check in the daemon until it holds or the
// request's deadline passes. Driven through handle(), so the deadline's way
// in is under test too.
describe("the waitFor op", () => {
  const WAIT = (id = 1, kind: "url" | "text" = "url", value = "/moved"): DaemonRequest => ({
    id,
    op: "waitFor",
    args: [kind, value],
  });
  const page = (met: boolean) => JSON.stringify({ met, url: "https://x/moved", title: "X" });
  /** A browser whose check answers `answers[i]` on read i (the last one after), on `clock`. */
  function reads(answers: Array<boolean | Error | "hang">, over: Partial<Browser> = {}) {
    let i = 0;
    const b = fakeBrowser({
      evaluate: async (expr: string) => {
        b.calls.push(["evaluate", [expr]]);
        const a = answers[Math.min(i++, answers.length - 1)];
        if (a === "hang") return new Promise(() => {});
        if (a instanceof Error) throw a;
        return page(a!);
      },
      ...over,
    });
    return b;
  }
  const evaluates = (b: { calls: Array<[string, unknown[]]> }) => b.calls.filter(([n]) => n === "evaluate").length;

  test("a check that turns true on the third read answers met after two 100 ms waits", async () => {
    const clock = manualClock();
    const b = reads([false, false, true]);
    const p = createHandler(b, {}, clock)(WAIT(), 10_000);
    expect(await clock.fulfilledAt(p)).toBe(200);
    expect(await p).toEqual({ id: 1, ok: true, result: { met: true, url: "https://x/moved", title: "X" } });
    // Three checks and the dialog log.
    expect(evaluates(b)).toBe(4);
  });

  test("with no deadline, a cancelled wait stops at its next read and sends no more", async () => {
    const clock = manualClock();
    const b = reads([false]);
    const h = createHandler(b, {}, clock);
    const p = h(WAIT());
    clock.setTimeout(() => h.cancelAction(), 250);
    expect(await clock.fulfilledAt(p)).toBe(300);
    expect(await p).toEqual({ id: 1, ok: false, error: "wait-for: cancelled" });
    expect(evaluates(b)).toBe(4);
  });

  test("a dialog the page answered during the wait is reported with the result", async () => {
    const clock = manualClock();
    const log = JSON.stringify([{ type: "confirm", message: "sure?", state: "accepted" }]);
    const b = reads([true], { evaluate: async (expr: string) => (expr.includes("log.splice") ? log : page(true)) });
    const p = createHandler(b, {}, clock)({ ...WAIT(), report: true }, 10_000);
    await clock.fulfilledAt(p);
    expect(await p).toEqual({
      id: 1,
      ok: true,
      result: { met: true, url: "https://x/moved", title: "X" },
      dialogs: [{ type: "confirm", message: "sure?", state: "accepted" }],
    });
  });

  test("a check that never holds answers not met by the deadline", async () => {
    const clock = manualClock();
    const b = reads([false]);
    const p = createHandler(b, {}, clock)(WAIT(), 450);
    expect(await clock.fulfilledAt(p)).toBe(450);
    expect(await p).toEqual({ id: 1, ok: true, result: { met: false, url: "https://x/moved", title: "X" } });
  });

  test("with no deadline it is still reading past 1 s", async () => {
    const clock = manualClock();
    const b = reads([false]);
    await expect(clock.settledAt(createHandler(b, {}, clock)(WAIT()), 1500)).rejects.toThrow("still pending at clock 1500");
    expect(evaluates(b)).toBe(16);
  });

  test("a read that throws counts as not yet", async () => {
    const clock = manualClock();
    const b = reads([new Error("navigated"), true]);
    const p = createHandler(b, {}, clock)(WAIT(), 10_000);
    expect(await clock.fulfilledAt(p)).toBe(100);
    expect((await p).result).toEqual({ met: true, url: "https://x/moved", title: "X" });
  });

  test("a read that does not settle holds the op past its deadline, and no second read is sent", async () => {
    const clock = manualClock();
    const b = reads(["hang"]);
    await expect(clock.settledAt(createHandler(b, {}, clock)(WAIT(), 450), 2000)).rejects.toThrow("still pending");
    expect(evaluates(b)).toBe(1);
  });

  test("a navigation an earlier command left pending lands before the first read", async () => {
    const clock = manualClock();
    const events: string[] = [];
    let pending = true;
    clock.setTimeout(() => {
      pending = false;
      events.push("landed");
    }, 300);
    const b = reads([true], {
      evaluate: async (expr: string) => {
        if (!expr.includes("log.splice")) events.push("read");
        return page(true);
      },
    });
    // A getter, not a value: fakeBrowser's spread would copy a value once.
    Object.defineProperty(b, "navigationPending", { get: () => pending });
    await clock.fulfilledAt(createHandler(b, {}, clock)(WAIT(), 10_000));
    expect(events).toEqual(["landed", "read"]);
  });

  test("on a page whose every read takes 100 ms, the timeout still says the check never held and names the page (#317)", async () => {
    const h = createHandler(
      fakeBrowser({
        evaluate: async () => {
          await Bun.sleep(100);
          return page(false);
        },
      }),
    );
    const replies: DaemonResponse[] = [];
    dispatch(WAIT(1, "text", "Never"), { handle: h, soFar: h.soFar, serialize: createSerializer(), timeoutMs: 600, reply: (r) => void replies.push(r) });
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: true, result: { met: false, url: "https://x/moved", title: "X" } }]);
  });

  test("a check that held is the answer even when the read of the dialog log after it hangs", async () => {
    const answers = [false, true];
    const h = createHandler(fakeBrowser({ evaluate: async (expr: string) => (expr.includes("log.splice") ? new Promise(() => {}) : page(answers.shift()!)) }));
    const replies: DaemonResponse[] = [];
    dispatch(WAIT(), { handle: h, soFar: h.soFar, serialize: createSerializer(), timeoutMs: 400, reply: (r) => void replies.push(r) });
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: true, result: { met: true, url: "https://x/moved", title: "X" } }]);
  });

  test("what a timed-out wait-for found is not the next request's answer", async () => {
    const h = createHandler(fakeBrowser({ evaluate: async () => page(false), click: () => new Promise(() => {}) }));
    const replies: DaemonResponse[] = [];
    const lane = { handle: h, soFar: h.soFar, serialize: createSerializer(), timeoutMs: 100, reply: (r: DaemonResponse) => void replies.push(r) };
    dispatch(WAIT(), lane);
    await waitFor(() => replies.length >= 1, 3000);
    dispatch({ id: 2, op: "click", args: ["#b"] }, lane);
    await waitFor(() => replies.length >= 2, 3000);
    expect(replies).toEqual([
      { id: 1, ok: true, result: { met: false, url: "https://x/moved", title: "X" } },
      { id: 2, ok: false, error: "'click' timed out after 100ms" },
    ]);
  });

  test("a page that answers no check before the timeout gets the plain timeout", async () => {
    const h = createHandler(reads(["hang"]));
    const replies: DaemonResponse[] = [];
    dispatch(WAIT(), { handle: h, soFar: h.soFar, serialize: createSerializer(), timeoutMs: 100, reply: (r) => void replies.push(r) });
    await waitFor(() => replies.length >= 1, 3000);
    expect(replies).toEqual([{ id: 1, ok: false, error: "'waitFor' timed out after 100ms" }]);
  });

  test("the value reaches the page as data, quotes and all", async () => {
    const clock = manualClock();
    const b = reads([true]);
    await clock.fulfilledAt(createHandler(b, {}, clock)(WAIT(1, "text", `it's "there"`), 10_000));
    expect(b.calls.find(([n]) => n === "evaluate")![1][0]).toContain(`(document.body?.innerText ?? '').includes("it's \\"there\\"")`);
  });
});
