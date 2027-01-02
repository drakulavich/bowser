// End-to-end: a session never hangs, and never reports a page it has not
// reached yet. Spec F9 and F10: docs/superpowers/specs/2026-09-26-p0-hangs-design.md.
//
// - F10: a click on a link to a page the server answers after 3 s waits for
//   that page; on WebKit only the page's navigate event shows the navigation
//   before the response arrives.
// - F9: an op that never settles fails at its budget; if it is still running
//   after a grace, the daemon reloads the page to free the WebView. Every
//   later request is bounded by its own budget, queue time included. `close`
//   always works.
//
// The daemon reads BOWSER_OP_TIMEOUT_MS when it spawns, so each session is
// opened with the budget its test needs.
//
// Skipped by default. Run with: BOWSER_E2E=1 bun test tests/e2e-hangs.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CommandContext } from "../src/commands/context.ts";
import { cmdClick, cmdFill } from "../src/commands/interaction.ts";
import { cmdClose, cmdGoto, cmdHistory, cmdOpen } from "../src/commands/navigation.ts";
import { cmdEval } from "../src/commands/scripting.ts";
import { cmdMarkdown, cmdSnapshot } from "../src/commands/snapshot.ts";
import { loadState } from "../src/state.ts";
import { waitFor } from "./helpers/daemons.ts";

const E2E = process.env.BOWSER_E2E === "1";
const runOrSkip = E2E ? describe : describe.skip;

const HOME_PAGE = `<!doctype html><title>Home</title>
<a href="/slow">Slow</a>
<button onclick="document.body.dataset.clicked = 'yes'">Stay</button>`;
const SLOW_PAGE = `<!doctype html><title>Slow</title><h1>Arrived</h1>`;
const SLOW_TWO_PAGE = `<!doctype html><title>Slow two</title><h1>Arrived twice</h1>`;
/** A page whose own global lexical `navigation` shadows the Navigation API
 *  for unqualified references in any script evaluated there. */
const SHADOWED_PAGE = `<!doctype html><title>Shadowed</title>
<script>let navigation = {};</script>
<a href="/slow">Slow</a>`;
/** A click that starts one slow navigation and, 200 ms later, replaces it
 *  with another: WebKit cancels the first (-999) while the second loads. */
const DOUBLE_PAGE = `<!doctype html><title>Double</title>
<button onclick="location.href = '/slow'; setTimeout(() => { location.href = '/slow2'; }, 200)">Twice</button>`;
/** ET-10 (#78): Send posts to a server that never answers. */
const FORM_PAGE = `<!doctype html><title>Form</title>
<form action="/never" method="post"><input name="a" aria-label="First"><input name="b" aria-label="Second"><button>Send</button></form>`;
/** ET-52: parsed at once, but its image never answers, so `load` never fires. */
const IMAGE_PAGE = `<!doctype html><title>Image</title><h1>Text is here</h1><img src="/never" alt=""><a href="/">Home</a>`;
/** Its script answers the first request only, so a reload never gets past parsing. */
const BLOCKED_PAGE = `<!doctype html><title>Blocked</title><script src="/once"></script><h1>Parsed</h1>`;
/** #363: its script never answers, so no goto gets past parsing. */
const STUCK_PAGE = `<!doctype html><title>Stuck</title><h1>Above</h1><script src="/never"></script><h1>Below</h1>`;
/** ET-13: a page whose script replaces it with the next one every 10 ms,
 *  well inside the 200 ms /late takes to answer. */
const bouncePage = (n: number) => `<!doctype html><title>Bounce ${n}</title><script>setTimeout(() => location.replace("/jsbounce?n=${n + 1}"), 10)</script>`;
const SLOW_MS = 3000;
/** openWith's retry window, from the end of its first open. That open and
 *  the last retry each take up to a budget, so a test that opens with it
 *  adds the window and two budgets to its own timeout. */
const OPEN_MS = 20_000;
const openTimeout = (budgetMs: number, bodyMs: number): number => OPEN_MS + 2 * budgetMs + bodyMs;
/** #98: Send posts to a server that never answers; 11 s later, after the
 *  navigation watch has given up, a script replaces that POST with another
 *  navigation that never answers either. */
const REDIRECT_PAGE = `<!doctype html><title>Redirect</title>
<form action="/never" method="post" onsubmit="setTimeout(() => { location.href = '/never2'; }, 11000)"><input name="b" aria-label="Second"><button>Send</button></form>`;

runOrSkip("e2e: a session never hangs, never reports a page it has not reached", () => {
  let tmp: string;
  let origHome: string | undefined;
  let origTimeout: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let base: string;
  let never2Requested: Promise<void> = Promise.resolve();
  let neverHits = 0;
  let onceHits = 0;
  let resolveNever2Requested = () => {};
  const sessions: string[] = [];

  /** Open a fresh session whose daemon has a budget of `budgetMs`, on the
   *  home page. This is setup, not the behaviour under test: a new daemon's
   *  first navigation can overrun a 1 s budget on a slow runner (CI run
   *  36294974018 failed in the F9 goto test's `open` with "'navigate' timed
   *  out"). The daemon keeps running, so a timed-out open is followed by
   *  `goto`s until one lands; each is bounded by the budget. */
  const openWith = async (session: string, budgetMs: number): Promise<CommandContext> => {
    process.env.BOWSER_OP_TIMEOUT_MS = String(budgetMs);
    sessions.push(session);
    const ctx: CommandContext = { session, json: false };
    let landed = await timed(() => cmdOpen(ctx, `${base}/`));
    const deadline = performance.now() + OPEN_MS;
    while (landed.error !== undefined) {
      expect(landed.error).toContain("timed out after");
      if (performance.now() > deadline) throw new Error(`setup: ${session} never reached ${base}/: ${landed.error}`);
      await Bun.sleep(200);
      landed = await timed(() => cmdGoto(ctx, `${base}/`));
    }
    return ctx;
  };

  /** A fresh session (url "") whose commands get `budgetMs`. The daemon starts
   *  with the default budget, so a slow first `state` does not fail the open
   *  (#164); each request's own budget still caps it at `budgetMs`. */
  const openFresh = async (session: string, budgetMs: number): Promise<CommandContext> => {
    delete process.env.BOWSER_OP_TIMEOUT_MS;
    sessions.push(session);
    const ctx: CommandContext = { session, json: false };
    await cmdOpen(ctx);
    process.env.BOWSER_OP_TIMEOUT_MS = String(budgetMs);
    return ctx;
  };

  /** How long `fn` took, and what it threw, if anything. */
  const timed = async (fn: () => Promise<unknown>): Promise<{ ms: number; error?: string }> => {
    const t0 = performance.now();
    try {
      await fn();
      return { ms: performance.now() - t0 };
    } catch (err) {
      return { ms: performance.now() - t0, error: err instanceof Error ? err.message : String(err) };
    }
  };

  beforeAll(async () => {
    origHome = process.env.HOME;
    origTimeout = process.env.BOWSER_OP_TIMEOUT_MS;
    never2Requested = new Promise<void>((resolve) => {
      resolveNever2Requested = resolve;
    });
    tmp = await mkdtemp(join(tmpdir(), "bowser-hangs-"));
    process.env.HOME = tmp;
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        // A server that never answers: the navigation never settles.
        if (path === "/never" || path === "/never2" || (path === "/once" && onceHits++ > 0)) {
          if (path === "/never2") resolveNever2Requested();
          else if (path === "/never") neverHits++;
          return new Promise<Response>(() => {});
        }
        if (path === "/slow" || path === "/slow2") await Bun.sleep(SLOW_MS);
        if (path === "/late") await Bun.sleep(200);
        if (path === "/half")
          return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("<!doctype html><title>Half</title><h1>Above</h1>")) }), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        if (path === "/204") return new Response(null, { status: 204 });
        if (path === "/zip") return new Response("PK", { headers: { "content-type": "application/zip" } });
        if (path === "/r302") return Response.redirect(`${base}/form`, 302);
        if (path === "/jsbounce")
          return new Response(bouncePage(Number(new URL(req.url).searchParams.get("n") ?? 0)), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        const page =
          {
            "/image": IMAGE_PAGE,
            "/blocked": BLOCKED_PAGE,
            "/stuck": STUCK_PAGE,
            "/slow": SLOW_PAGE,
            "/slow2": SLOW_TWO_PAGE,
            "/shadowed": SHADOWED_PAGE,
            "/double": DOUBLE_PAGE,
            "/form": FORM_PAGE,
            "/late": FORM_PAGE,
            "/redirect": REDIRECT_PAGE,
          }[path] ?? HOME_PAGE;
        return new Response(page, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    base = server.url.toString().replace(/\/$/, "");
  });

  afterAll(async () => {
    for (const session of sessions) {
      try {
        await cmdClose({ session, json: false });
      } catch {}
    }
    void server?.stop(true);
    if (origHome !== undefined) process.env.HOME = origHome;
    if (origTimeout === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
    else process.env.BOWSER_OP_TIMEOUT_MS = origTimeout;
    await rm(tmp, { recursive: true, force: true });
  });

  test(
    "F10: click on a link to a page served after 3 s waits for it, and snapshot shows it",
    async () => {
      const ctx = await openWith("slownav", 8000);
      await cmdSnapshot(ctx);
      const refs = (await loadState(ctx.session))!.refs;
      const link = refs.find((r) => r.name === "Slow")!.id;
      const stay = refs.find((r) => r.name === "Stay")!.id;

      // An action that navigates nowhere still costs only the grace window.
      const still = await timed(() => cmdClick(ctx, stay));
      expect(still.error).toBeUndefined();
      expect(still.ms).toBeLessThan(1000);

      const click = await timed(() => cmdClick(ctx, link));
      expect(click.error).toBeUndefined();
      expect(click.ms).toBeGreaterThanOrEqual(SLOW_MS - 500);

      const snap = await cmdSnapshot(ctx);
      expect(snap).toContain(`- Page URL: ${base}/slow`);
      expect(snap).toContain("- Page Title: Slow");
      expect(snap).toContain('heading "Arrived"');
    },
    openTimeout(8000, 30_000),
  );

  test(
    "F10: a page whose own `navigation` shadows the Navigation API still has its slow click awaited",
    async () => {
      const ctx = await openWith("shadowed", 8000);
      await cmdGoto(ctx, `${base}/shadowed`);
      await cmdSnapshot(ctx);
      const link = (await loadState(ctx.session))!.refs.find((r) => r.name === "Slow")!.id;
      const click = await timed(() => cmdClick(ctx, link));
      expect(click.error).toBeUndefined();
      const snap = await cmdSnapshot(ctx);
      expect(snap).toContain(`- Page URL: ${base}/slow`);
      expect(snap).toContain("- Page Title: Slow");
    },
    openTimeout(8000, 30_000),
  );

  test(
    "F10: a navigation that replaces the one the click started is awaited too",
    async () => {
      const ctx = await openWith("double", 12000);
      await cmdGoto(ctx, `${base}/double`);
      await cmdSnapshot(ctx);
      const button = (await loadState(ctx.session))!.refs.find((r) => r.name === "Twice")!.id;
      const click = await timed(() => cmdClick(ctx, button));
      expect(click.error).toBeUndefined();
      // The second page is requested at ~200 ms and served 3 s later.
      expect(click.ms).toBeGreaterThanOrEqual(SLOW_MS);
      const snap = await cmdSnapshot(ctx);
      expect(snap).toContain(`- Page URL: ${base}/slow2`);
      expect(snap).toContain("- Page Title: Slow two");
    },
    openTimeout(12000, 30_000),
  );

  test(
    "F9: after an eval that never settles, the next eval works or fails within its budget, recovery frees the session, and close works",
    async () => {
      const budget = 1000;
      const ctx = await openWith("hangeval", budget);

      // The page holds the resolver, so the promise stays reachable and never
      // settles. An unreachable one is not a hang: JSC collects it and WebKit
      // rejects the evaluate "no longer reachable" (~6 s, measured).
      // `command` is what run() sets: the timeout names the command (F21).
      const stuck = await timed(() => cmdEval({ ...ctx, command: "eval" }, "new Promise((resolve) => { window.hold = resolve; })"));
      expect(stuck.error).toBe(`'eval' timed out after ${budget}ms (in its 'evaluate' step)`);
      expect(stuck.ms).toBeLessThan(budget + 1000);

      // Sent at once: the reload comes after a grace (the 1 s budget here) and
      // WebKit frees the stuck evaluate ~2.4-3 s after it,
      // so this one may time out in the queue, but never past its own budget.
      const next = await timed(() => cmdEval(ctx, "1"));
      if (next.error) {
        expect(next.error).toBe(
          `'evaluate' timed out after ${budget}ms (waiting for 'evaluate', which timed out and is still running; run 'bowser close' if the session stays stuck)`,
        );
      }
      expect(next.ms).toBeLessThan(budget + 1000);

      // Spec F9: from here each command either works, after the recovery
      // reload freed the evaluate, or fails fast in the queue within its own
      // budget. Locally the reload frees it ~2.4-3 s after it runs; on the CI
      // runner it had not within 8 s (PR #46), so both outcomes are accepted
      // and neither may take longer than a budget. Recovery itself is pinned
      // by the goto test below and the dispatch unit tests.
      //
      // A third outcome, also within F9: the lane frees while an attempt is
      // queued, so it runs on what is left of its budget from receipt, and can
      // overrun it there. It then fails as a running op, without the "waiting
      // for" tail (CI run 36299769857; pinned by the dispatch unit test "a
      // request that reaches the head of the queue with too little budget
      // left …"). It is still bounded by its budget.
      const QUEUED = `'eval' timed out after ${budget}ms (in its 'evaluate' step) (waiting for 'evaluate', which timed out and is still running; run 'bowser close' if the session stays stuck)`;
      const RAN_OUT = `'eval' timed out after ${budget}ms (in its 'evaluate' step)`;
      // Where the reload did not free it (CI), the session is marked stuck
      // until it settles, and each attempt is answered at once (#78).
      const STUCK = "session is stuck: 'eval' is still running after a reload; run 'bowser close'";
      let href: string | undefined;
      const deadline = performance.now() + 20_000;
      while (href === undefined && performance.now() < deadline) {
        const attempt = await timed(async () => {
          href = await cmdEval({ ...ctx, command: "eval" }, "location.href");
        });
        expect(attempt.ms).toBeLessThan(budget + 1000);
        if (attempt.error) {
          expect([QUEUED, RAN_OUT, STUCK]).toContain(attempt.error);
          await Bun.sleep(200);
        }
      }
      if (href !== undefined) expect(href).toBe(`${base}/`);

      const close = await timed(() => cmdClose(ctx));
      expect(close.error).toBeUndefined();
      expect(close.ms).toBeLessThan(5000);
    },
    openTimeout(1000, 45_000),
  );

  test(
    "a goto to an address that opens no page fails at once, and the next command runs on the page left (#368)",
    async () => {
      const ctx = await openWith("nopage", 8000);
      for (const url of [`${base}/204`, `${base}/zip`, `file://${tmp}/`]) {
        const goto = await timed(() => cmdGoto(ctx, url));
        expect(goto.error).toBe(
          `navigate: ${url} opens no page: it is a download, a directory, empty (204) or for another app; the page open before is still there`,
        );
        expect(goto.ms).toBeLessThan(2000);
        const next = await timed(async () => expect(await cmdEval(ctx, "location.href")).toBe(`${base}/`));
        expect(next.error).toBeUndefined();
        expect(next.ms).toBeLessThan(1000);
      }
    },
    openTimeout(8000, 15_000),
  );

  test(
    "a goto to an address that opens no page fails at once on a page the history went back to (#368)",
    async () => {
      const ctx = await openWith("nopageback", 8000);
      await cmdEval(ctx, "window.kept = 'yes'");
      await cmdEval(ctx, "void (location.href = '/form')");
      expect(await waitFor(async () => (await cmdEval(ctx, "location.pathname").catch(() => "")) === "/form")).toBe(true);
      await cmdHistory(ctx, "back");
      expect(await cmdEval(ctx, "window.kept")).toBe("yes");
      const goto = await timed(() => cmdGoto(ctx, `${base}/204`));
      expect(goto.error).toContain("opens no page");
      expect(goto.ms).toBeLessThan(2000);
    },
    openTimeout(8000, 10_000),
  );

  test(
    "F9: after a goto whose server never answers, the next command is bounded by its budget",
    async () => {
      const budget = 1000;
      const ctx = await openWith("hanggoto", budget);

      const stuck = await timed(() => cmdGoto({ ...ctx, command: "goto" }, `${base}/never`));
      expect(stuck.error).toBe(`'goto' timed out after ${budget}ms (in its 'navigate' step)`);

      // Sent at once: the daemon reloads only after a grace (the 1 s budget
      // here), so this may time out in the queue, but never past its budget.
      const next = await timed(() => cmdEval(ctx, "location.href"));
      expect(next.ms).toBeLessThan(budget + 1000);
      if (next.error) expect(next.error).toContain("(waiting for 'navigate', which timed out and is still running");

      // The reload cancels the stuck navigation at once: the session works
      // again, on the page it was on.
      let href: string | undefined;
      const deadline = performance.now() + 5000;
      while (href === undefined && performance.now() < deadline) {
        try {
          href = await cmdEval(ctx, "location.href");
        } catch {
          await Bun.sleep(200);
        }
      }
      expect(href).toBe(`${base}/`);

      const close = await timed(() => cmdClose(ctx));
      expect(close.error).toBeUndefined();
      expect(close.ms).toBeLessThan(5000);
    },
    openTimeout(1000, 30_000),
  );

  test("ET-52: open and goto of a page whose image never loads answer within the 5 s cap, and the session goes on", async () => {
    process.env.BOWSER_OP_TIMEOUT_MS = "20000";
    const ctx: CommandContext = { session: "hangimage", json: false };
    sessions.push(ctx.session);

    const open = await timed(() => cmdOpen(ctx, `${base}/image`));
    expect(open).toEqual({ ms: expect.any(Number) });
    expect(open.ms).toBeLessThan(8000);
    const goto = await timed(() => cmdGoto({ ...ctx, command: "goto" }, `${base}/image`));
    expect(goto.error).toBeUndefined();
    expect(goto.ms).toBeLessThan(8000);

    expect(await cmdEval(ctx, "document.title + ' / ' + document.querySelector('h1').textContent")).toBe("Image / Text is here");
    expect(await cmdEval(ctx, "location.href")).toBe(`${base}/image`);
    // The load left running is stopped first: a click on a link lands, and so does a goto.
    await cmdSnapshot(ctx);
    const home = (await loadState(ctx.session))!.refs.find((r) => r.name === "Home")!.id;
    const click = await timed(() => cmdClick(ctx, home));
    expect(click.error).toBeUndefined();
    expect(await cmdEval(ctx, "location.href")).toBe(`${base}/`);
    await cmdGoto(ctx, `${base}/image`);
    expect(await cmdGoto(ctx, `${base}/`)).toContain(`${base}/`);
  }, 60_000);
  test(
    "reload of a page whose image never loads answers within the cap, twice, and the session goes on",
    async () => {
      const ctx = await openWith("reloadimage", 20_000);
      await cmdGoto(ctx, `${base}/image`);
      for (let i = 0; i < 2; i++) {
        await cmdEval(ctx, "window.before = true");
        const reload = await timed(() => cmdHistory(ctx, "reload"));
        expect(reload.error).toBeUndefined();
        expect(reload.ms).toBeLessThan(8000);
        expect(await cmdEval(ctx, "document.title + ' ' + (window.before ?? 'reloaded')")).toBe("Image reloaded");
      }
      await cmdSnapshot(ctx);
      const home = (await loadState(ctx.session))!.refs.find((r) => r.name === "Home")!.id;
      await cmdClick(ctx, home);
      expect(await cmdEval(ctx, "location.href")).toBe(`${base}/`);
    },
    openTimeout(20_000, 40_000),
  );
  test("a reload held in parsing by a script that never answers times out, and the next goto works", async () => {
    const ctx = await openFresh("reloadparsing", 25_000);
    await cmdGoto(ctx, `${base}/blocked`);
    process.env.BOWSER_OP_TIMEOUT_MS = "4000";
    const reload = await timed(() => cmdHistory(ctx, "reload"));
    expect(reload.error).toContain("'reload' timed out after 4000ms");
    // Queued behind the recovery, which gives the replacing reload 10 s to land.
    process.env.BOWSER_OP_TIMEOUT_MS = "25000";
    expect(await cmdGoto(ctx, `${base}/form`)).toBe(`navigated to ${base}/form`);
  }, 60_000);
  test.each([
    ["a script that never answers", "363-script", "/", "/stuck"],
    ["a script that never answers, as the session's first page", "363-first", undefined, "/stuck"],
    ["a body that stalls halfway", "363-body", "/", "/half"],
  ])(
    "#363: after a goto held in parsing by %s times out, the next goto works",
    async (_, session, from, path) => {
      const ctx = await openFresh(session, 25_000);
      if (from) await cmdGoto(ctx, base + from);
      process.env.BOWSER_OP_TIMEOUT_MS = "4000";
      const stuck = await timed(() => cmdGoto({ ...ctx, command: "goto" }, base + path));
      expect(stuck.error).toBe("'goto' timed out after 4000ms (in its 'navigate' step)");
      // Recovery starts 2 s after the timeout; the old reload freed the stalled body only after 8 s.
      process.env.BOWSER_OP_TIMEOUT_MS = "6000";
      expect(await cmdEval(ctx, "location.pathname + ' ' + document.querySelector('h1')?.textContent")).toBe(`${path} Above`);
      expect(await cmdGoto(ctx, `${base}/form`)).toBe(`navigated to ${base}/form`);
      expect(await cmdEval(ctx, "document.title")).toBe("Form");
    },
    60_000,
  );
  // Retried until https://github.com/oven-sh/bun/issues/47396 is fixed (#256): the page's own navigation can land under our URL.
  test(
    "ET-13: a goto during the page's own script navigation lands where asked or says it was replaced; a redirect still lands",
    async () => {
      const ctx = await openWith("et13-bounce", 8000);
      expect(await cmdGoto(ctx, `${base}/r302`)).toContain(`navigated to ${base}/form`);
      expect(await cmdEval(ctx, "location.href")).toBe(`${base}/form`);
      const replaced = (path: string) =>
        `navigate: the navigation to ${base}${path} was cancelled by another navigation; run 'bowser snapshot' to see where the page is`;
      for (let i = 0; i < 10; i++) {
        // From a page still bouncing (a replaced goto below), this goto can be replaced too; either way the page bounces.
        const bounce = await timed(() => cmdGoto(ctx, `${base}/jsbounce`));
        if (bounce.error !== undefined) expect(bounce.error).toBe(replaced("/jsbounce"));
        let text = "";
        const goto = await timed(async () => {
          text = await cmdGoto(ctx, `${base}/late`);
        });
        if (goto.error === undefined) {
          expect(text).toContain(`navigated to ${base}/late`);
          expect(await cmdEval(ctx, "location.href")).toBe(`${base}/late`);
        } else {
          expect(goto.error).toBe(replaced("/late"));
        }
      }
    },
    { timeout: openTimeout(8000, 60_000), retry: 2 },
  );
  // #248 review: the cap stores its document id on the page's document, which a page can make non-extensible.
  test(
    "ET-52: a goto from a page that made its document non-extensible still answers within the cap",
    async () => {
      const ctx = await openWith("hangsealed", 20_000);
      expect(await cmdEval(ctx, "Object.preventExtensions(document), Object.isExtensible(document)")).toBe("false");
      const goto = await timed(() => cmdGoto({ ...ctx, command: "goto" }, `${base}/image`));
      expect(goto.error).toBeUndefined();
      expect(goto.ms).toBeLessThan(8000);
      expect(await cmdEval(ctx, "document.title")).toBe("Image");
    },
    openTimeout(20_000, 30_000),
  );
  // ET-38: a killed client's op used to keep its whole budget in the daemon,
  // and with no budget (0) it held the session for good.
  test(
    "ET-38: with no budget, a goto whose client is killed is recovered, and the next command works",
    async () => {
      const ctx = await openWith("hangkilled", 0);
      const hits = neverHits;
      const goto = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "goto", `${base}/never`, "-s", ctx.session], {
        env: { ...process.env, HOME: tmp },
        stdout: "ignore",
        stderr: "ignore",
      });
      expect(await waitFor(() => neverHits > hits, 10_000)).toBe(true);
      goto.kill("SIGKILL");
      await goto.exited;

      // A smaller budget bounds each attempt: before the fix the first one
      // waited the whole 25 s behind the killed goto and failed. After it the
      // goto ends 5 s after the kill, and its recovery 2 s later.
      process.env.BOWSER_OP_TIMEOUT_MS = "25000";
      const killedAt = performance.now();
      let href: string | undefined;
      let last: string | undefined;
      while (href === undefined && performance.now() - killedAt < 20_000) {
        try {
          href = await cmdEval(ctx, "location.href");
        } catch (err) {
          last = String(err);
          await Bun.sleep(200);
        }
      }
      expect({ href, last: href ? undefined : last }).toEqual({ href: `${base}/`, last: undefined });
      expect(performance.now() - killedAt).toBeLessThan(20_000);
    },
    openTimeout(0, 30_000),
  );

  // #48: from a fresh session nothing has committed yet (the view's url is
  // ""), so reload() has no page to reload and does nothing, and WebKit
  // refuses navigate() while one is pending. Before the fix every later
  // command failed at its budget until `close`.
  test("#48: after a first goto from about:blank whose server never answers, recovery frees the session", async () => {
    const budget = 1000;
    const ctx = await openFresh("hangfirst", budget);

    const stuck = await timed(() => cmdGoto({ ...ctx, command: "goto" }, `${base}/never`));
    expect(stuck.error).toBe(`'goto' timed out after ${budget}ms (in its 'navigate' step)`);

    // Recovery runs a grace (the budget) after the timeout; each attempt
    // until then fails within its own budget.
    let landed: string | undefined;
    const deadline = performance.now() + 10_000;
    while (landed === undefined && performance.now() < deadline) {
      const attempt = await timed(async () => {
        landed = await cmdGoto(ctx, `${base}/`);
      });
      expect(attempt.ms).toBeLessThan(budget + 1000);
      if (attempt.error) await Bun.sleep(200);
    }
    expect(landed).toContain(`${base}/`);
    expect(await cmdEval(ctx, "location.href")).toBe(`${base}/`);

    const close = await timed(() => cmdClose(ctx));
    expect(close.error).toBeUndefined();
    expect(close.ms).toBeLessThan(5000);
  }, 30_000);

  // #67: from a fresh session (url "") recovery's location.replace is itself
  // an evaluate, and WebKit refuses it while the stuck one is pending; reload()
  // has no page. Before the fix every later command failed in the queue until
  // `close` (still stuck at 90 s, measured). navigate("about:blank") frees the
  // stuck evaluate ~3.2 s after it runs (measured on a bare WebView).
  test("#67: after an eval that never settles in a fresh session, recovery frees the session", async () => {
    const budget = 1000;
    const ctx = await openFresh("hangfresh", budget);

    const stuck = await timed(() => cmdEval({ ...ctx, command: "eval" }, "new Promise((resolve) => { window.hold = resolve; })"));
    expect(stuck.error).toBe(`'eval' timed out after ${budget}ms (in its 'evaluate' step)`);

    // Recovery runs a grace (the budget) after the timeout, and the stuck
    // evaluate is freed ~3.2 s after that. Each attempt until then fails
    // within its own budget; the session must answer well before the deadline.
    const t0 = performance.now();
    let href: string | undefined;
    const deadline = t0 + 15_000;
    while (href === undefined && performance.now() < deadline) {
      const attempt = await timed(async () => {
        href = await cmdEval({ ...ctx, command: "eval" }, "location.href");
      });
      expect(attempt.ms).toBeLessThan(budget + 1000);
      if (attempt.error) await Bun.sleep(200);
    }
    expect(href).toBe("about:blank");

    const close = await timed(() => cmdClose(ctx));
    expect(close.error).toBeUndefined();
    expect(close.ms).toBeLessThan(5000);
  }, 30_000);

  // ET-10 (#78): a selector click started while the page's POST is still
  // unanswered never resolved on WebKit, so this fill hung until its budget.
  test(
    "ET-10: after a submit to a server that never answers, the next fill types or says the page is still loading, within its budget",
    async () => {
      const ctx = await openWith("et10", 30_000);
      await cmdGoto(ctx, `${base}/form`);
      await cmdSnapshot(ctx);
      const refs = (await loadState(ctx.session))!.refs;
      const ref = (name: string) => refs.find((r) => r.name === name)!.id;
      await cmdFill(ctx, ref("First"), "hello");
      // Returns at the navigation watch's 10 s cap with the POST still pending.
      const submit = await timed(() => cmdClick(ctx, ref("Send")));
      expect(submit.error).toBeUndefined();

      process.env.BOWSER_OP_TIMEOUT_MS = "3000";
      const fill = await timed(() => cmdFill({ ...ctx, command: "fill" }, ref("Second"), "AFTER"));
      expect(fill.ms).toBeLessThan(3500);
      if (fill.error) expect(fill.error).toBe(`page is still loading ${base}/never; retry later, or run 'bowser close'`);
      else expect(await cmdEval(ctx, "document.querySelector('[name=b]').value")).toBe("AFTER");

      // The daemon's budget is 30 s; the timeout names the command's own.
      // The page holds the resolver: JSC collects an unreachable promise and
      // WebKit then rejects the evaluate "no longer reachable" (#100).
      const hung = await timed(() => cmdEval({ ...ctx, command: "eval" }, "new Promise((resolve) => { window.hold = resolve; })"));
      expect(hung.error).toBe("'eval' timed out after 3000ms (in its 'evaluate' step)");

      const close = await timed(() => cmdClose(ctx));
      expect(close.error).toBeUndefined();
      expect(close.ms).toBeLessThan(2000);
    },
    openTimeout(30_000, 40_000),
  );

  test(
    "#98: a navigation that replaces the pending one after the watch ends still holds the next fill",
    async () => {
      const ctx = await openWith("replaced", 30_000);
      await cmdGoto(ctx, `${base}/redirect`);
      await cmdSnapshot(ctx);
      const refs = (await loadState(ctx.session))!.refs;
      const ref = (name: string) => refs.find((r) => r.name === name)!.id;
      const submit = await timed(() => cmdClick(ctx, ref("Send")));
      expect(submit.error).toBeUndefined();
      // Wait for the server to see the replacement request. The page's 11 s
      // timer starts at submit, before cmdClick returns; bound this wait so a
      // broken repro cannot hold the suite indefinitely.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const requested = await Promise.race([
        never2Requested.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), 15_000);
        }),
      ]);
      clearTimeout(timeout);
      expect(requested).toBe(true);

      process.env.BOWSER_OP_TIMEOUT_MS = "3000";
      const fill = await timed(() => cmdFill({ ...ctx, command: "fill" }, ref("Second"), "AFTER"));
      expect(fill.error).toBe(`page is still loading ${base}/never2; retry later, or run 'bowser close'`);

      const close = await timed(() => cmdClose(ctx));
      expect(close.error).toBeUndefined();
    },
    openTimeout(30_000, 60_000),
  );

  test("#367: open and goto to another fragment of the open page answer at once and keep the page's state", async () => {
    const ctx = await openWith("hangfragment", 5000);
    const file = join(tmp, "a page.html");
    await Bun.write(file, HOME_PAGE);
    for (const url of [`${base}/`, Bun.pathToFileURL(file).href]) {
      await cmdGoto(ctx, url);
      await cmdEval(ctx, "window.kept = 'yes'");
      expect(await cmdGoto(ctx, `${url}#b`)).toBe(`navigated to ${url}#b`);
      expect(await cmdOpen(ctx, `${url}#é`)).toBe(`opened ${url}#%C3%A9  "Home"`);
      expect(await cmdEval(ctx, "window.kept + ' ' + location.href")).toBe(`yes ${url}#%C3%A9`);
    }
  }, 60_000);
  test("#367: goto to a fragment whose hashchange handler opens a slow page answers once that page is there", async () => {
    const ctx = await openWith("hanghashchange", 10_000);
    await cmdEval(ctx, "void addEventListener('hashchange', () => { location.href = '/slow'; })");
    expect(await cmdGoto(ctx, `${base}/#b`)).toBe(`navigated to ${base}/slow`);
    expect(await cmdEval(ctx, "document.title")).toBe("Slow");
  }, 60_000);

  test("#367: goto to a fragment drops a slow page still on its way and keeps the open page's own requests", async () => {
    const ctx = await openWith("hangfragpending", 10_000);
    await cmdEval(ctx, "void (window.got = '', fetch('/slow').then((r) => r.text()).then(() => { got = 'fetched'; }, (e) => { got = String(e); }))");
    expect(await cmdGoto(ctx, `${base}/#b`)).toBe(`navigated to ${base}/#b`);
    await cmdEval(ctx, "new Promise((r) => { const t = setInterval(() => { if (got) { clearInterval(t); r(); } }, 20); })");
    expect(await cmdEval(ctx, "got")).toBe("fetched");
    await cmdEval(ctx, "void (location.href = '/slow')");
    expect(await cmdGoto(ctx, `${base}/#c`)).toBe(`navigated to ${base}/#c`);
  }, 60_000);

  test("markdown <url> fails and ends its browser process when that process stops answering", async () => {
    process.env.BOWSER_OP_TIMEOUT_MS = "1000";
    const browser = async () =>
      Number(await new Response(Bun.spawn(["pgrep", "-P", String(process.pid), "-f", "own-browser-main"], { stdout: "pipe" }).stdout).text());
    const read = timed(() => cmdMarkdown({ session: "default", json: false }, `${base}/never`));
    expect(await waitFor(async () => (await browser()) > 0)).toBe(true);
    process.kill(await browser(), "SIGSTOP");
    expect((await read).error).toBe("the browser did not answer within 1000ms");
    expect(await waitFor(async () => (await browser()) === 0)).toBe(true);
  }, 30_000);
});
