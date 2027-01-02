// Command-layer tests with a fake daemon client. No real browser needed.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import pkg from "../package.json";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { COMMANDS, findCommand } from "../src/cli/registry.ts";
import { reportFailure, run } from "../src/cli.ts";
import { cmdConsole } from "../src/commands/console.ts";
import { cmdDialog } from "../src/commands/dialog.ts";
import { readStdin, reply, syncState, type CommandContext } from "../src/commands/context.ts";
import { pidPath, type ConnectOptions } from "../src/daemon/client.ts";
import { looksLikeBowser, looksLikeOurDaemon } from "../src/daemon/pidfile.ts";
import { cmdCheck, cmdClick, cmdFill, cmdHover, cmdPress, cmdResize, cmdSelect, cmdType, cmdUncheck } from "../src/commands/interaction.ts";
import { closeOne, cmdClose, cmdGoto, cmdHistory, cmdList, cmdOpen, cmdWaitFor, type ProcessOps } from "../src/commands/navigation.ts";
import { cmdEval, cmdRunCode } from "../src/commands/scripting.ts";
import type { DialogReport, FullPageShot } from "../src/daemon/protocol.ts";
import { cmdMarkdown, cmdScreenshot, cmdSnapshot } from "../src/commands/snapshot.ts";
import {
  cmdLocalStorageClear,
  cmdLocalStorageDelete,
  cmdLocalStorageGet,
  cmdLocalStorageList,
  cmdLocalStorageSet,
  cmdSessionStorageClear,
  cmdSessionStorageDelete,
  cmdSessionStorageGet,
  cmdSessionStorageList,
  cmdSessionStorageSet,
} from "../src/commands/web-storage.ts";
import type { AriaNode, SnapshotResult } from "../src/snapshot.ts";
import { ensureSessionDir, maxSessionNameLength, saveState, loadState, sessionDir, sessionsRoot, statePath, type Ref } from "../src/state.ts";
import { holdSession, killDaemons } from "./helpers/daemons.ts";
import { longHome } from "./helpers/long-home.ts";
import { fakeClient, type FakeClient, type FakeHandlers } from "./helpers/fake-client.ts";
import { lineSocket } from "./helpers/fake-daemon.ts";
import { fillScript, opensColorPicker, READ_VIEWPORT, resolveRefScript, runCodeScript, SNAPSHOT_SCRIPT, storageSetScript } from "../src/page-scripts.ts";
import { UserError } from "../src/errors.ts";
import { usageOf } from "../src/cli/help.ts";

/** An evaluate handler that answers the ref-resolve script the way the page
 *  would: the element's fresh selector, or null when it is gone. Any other
 *  script evaluates to undefined, the fake's default. */
function resolving(live: Record<string, string | null>) {
  return (expr: string): unknown => {
    const id = resolvedId(expr);
    return id !== undefined && id in live ? live[id] : undefined;
  };
}

/** The ref a resolve script looks up, or undefined for any other script. */
function resolvedId(expr: string): string | undefined {
  return /\.byRef\?\.get\("(e\d+)"\)/.exec(expr)?.[1];
}

async function seedRefs() {
  await saveState({
    name: "default",
    url: "https://x",
    title: "X",
    refs: [
      { id: "e1", role: "link", name: "Home", tag: "a" },
      { id: "e2", role: "textbox", name: "Email", tag: "input" },
      { id: "e3", role: "combobox", name: "Color", tag: "select" },
      { id: "e4", role: "checkbox", name: "Agree", tag: "input" },
    ],
    doc: "d1",
    updatedAt: Date.now(),
  });
}

let tmp: string;
let origHome: string | undefined;

beforeAll(async () => {
  origHome = process.env.HOME;
  tmp = await mkdtemp(join(tmpdir(), "bowser-cmdtest-"));
  process.env.HOME = tmp;
});

afterAll(async () => {
  if (origHome !== undefined) process.env.HOME = origHome;
  await rm(tmp, { recursive: true, force: true });
});

let session: string;
beforeEach(() => {
  session = "s-" + Math.random().toString(36).slice(2, 8);
});

const ctx = (overrides: Partial<CommandContext> = {}): CommandContext => ({
  session,
  json: false,
  ...overrides,
});

describe("open", () => {
  test("navigates and saves state", async () => {
    const c = fakeClient({});
    const out = await cmdOpen({ ...ctx(), connect: async () => c }, "https://x");
    expect(out).toContain("opened https://x");
    expect(c.calls).toContainEqual(["navigate", ["https://x"]]);
  });
  test("--json", async () => {
    const c = fakeClient({});
    const out = await cmdOpen({ ...ctx({ json: true }), connect: async () => c }, "https://x");
    expect(JSON.parse(out)).toEqual({ ok: true, url: "https://x", title: "Fake https://x" });
  });
  // #196: a redirect leaves the page somewhere other than where open sent it.
  test("reports the URL the page landed on, not the one asked for", async () => {
    const text = await cmdOpen({ ...ctx(), connect: async () => redirecting() }, "https://y");
    const json = await cmdOpen({ ...ctx({ json: true }), connect: async () => redirecting() }, "https://y");
    expect(text).toBe(`opened https://y/landed  "Landed"`);
    expect(JSON.parse(json)).toEqual({ ok: true, url: "https://y/landed", title: "Landed" });
  });
});

/** A daemon whose page redirects: navigate("https://y") lands on "https://y/landed". */
function redirecting() {
  let url = "about:blank";
  return fakeClient({
    navigate: (to) => {
      url = `${to}/landed`;
    },
    state: () => ({ url, title: url === "about:blank" ? "" : "Landed" }),
  });
}

// F28: only `open` may start a daemon on a session whose browser exited;
// connectOrSpawn refuses the rest. `close` never spawns at all.
describe("which commands may replace a browser that exited", () => {
  for (const [argv, reopen] of [
    [["open", "https://x"], true],
    [["open"], true],
    [["goto", "https://x"], false],
    [["eval", "1"], false],
    [["reload"], false],
  ] as const) {
    test(`${argv.join(" ")}: reopen ${reopen}`, async () => {
      const seen: Array<ConnectOptions | undefined> = [];
      await run([...argv], {
        connect: async (_s, opts) => {
          seen.push(opts);
          return fakeClient({});
        },
      });
      expect(seen.length).toBeGreaterThan(0);
      expect(Boolean(seen[0]?.reopen)).toBe(reopen);
    });
  }
});

describe("open --persistent / --profile", () => {
  /** Run `open` through its registry entry, as the CLI does, with a fake
   *  connector that records the options the daemon would be spawned with. */
  async function openWith(flags: Record<string, string | boolean>, running: { profile?: string } | "spawned" = "spawned") {
    const seen: Array<{ spawn?: boolean; profile?: string } | undefined> = [];
    let c = fakeClient({});
    const connect: CommandContext["connect"] = async (_s, opts) => {
      seen.push(opts);
      // A freshly spawned daemon runs with whatever store it was handed.
      const profile = running === "spawned" ? opts?.profile : running.profile;
      c = fakeClient({ state: () => ({ url: "https://x", title: "X", ...(profile ? { profile } : {}) }) });
      return c;
    };
    const out = await findCommand("open")!.run({ ...ctx(), connect }, { positional: ["https://x"], flags });
    return { out, seen, calls: () => c.calls };
  }

  test("--persistent hands the daemon ~/.bowser/profiles/<session>", async () => {
    const { seen } = await openWith({ persistent: true });
    const expected = join(tmp, ".bowser", "profiles", session);
    expect(seen[0]?.profile).toBe(expected);
  });

  test("--profile=rel/dir hands the daemon that directory resolved against the cwd", async () => {
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      const { seen } = await openWith({ profile: "rel/dir" });
      const expected = join(process.cwd(), "rel", "dir");
      expect(seen[0]?.profile).toBe(expected);
      expect(isAbsolute(seen[0]!.profile!)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  test("--profile wins over --persistent", async () => {
    const dir = join(tmp, "explicit-profile");
    const { seen } = await openWith({ persistent: true, profile: dir });
    expect(seen[0]?.profile).toBe(dir);
  });

  test("no flag hands the daemon no profile", async () => {
    const { seen, calls } = await openWith({});
    expect(seen[0]?.profile).toBeUndefined();
    expect(calls().map(([op]) => op)).toEqual(["state", "navigate", "state"]);
  });

  test("records the profile the daemon reports, or null for none (#93)", async () => {
    await openWith({ persistent: true });
    expect((await loadState(session))?.profile).toBe(join(tmp, ".bowser", "profiles", session));
    const dir = join(tmp, "recorded-profile");
    await openWith({ profile: dir });
    expect((await loadState(session))?.profile).toBe(dir);
    await openWith({});
    expect((await loadState(session))?.profile).toBeNull();
    // A daemon already running on a store: plain `open` records that store.
    await openWith({}, { profile: dir });
    expect((await loadState(session))?.profile).toBe(dir);
  });

  test("a failed open records the profile of the daemon it started", async () => {
    const previous = join(tmp, "previous-profile");
    const current = join(tmp, "current profile");
    await saveState({ name: session, url: "https://old", title: "Old", refs: [], updatedAt: 1, profile: previous });
    const client = fakeClient({
      state: () => ({ url: "about:blank", title: "", profile: current }),
      navigate: () => {
        throw new Error("navigation failed");
      },
    });
    const connect: CommandContext["connect"] = async () => client;
    const error = await cmdOpen(ctx({ connect }), "https://unreachable.example", {}).then(
      () => undefined,
      (err: Error) => err,
    );
    expect(error?.message).toBe("navigation failed");
    expect((await loadState(session))?.profile).toBe(current);
  });

  test("a failed open on a live session keeps the saved refs", async () => {
    const refs = [{ id: "e3", role: "link", name: "Home", tag: "a" }];
    await saveState({ name: session, url: "https://old", title: "Old", refs, updatedAt: 1, profile: null });
    const client = fakeClient({
      state: () => ({ url: "https://old", title: "Old" }),
      navigate: () => {
        throw new Error("navigation failed");
      },
    });
    const connect: CommandContext["connect"] = async () => client;
    await cmdOpen(ctx({ connect }), "https://unreachable.example", {}).catch(() => {});
    expect((await loadState(session))?.refs).toEqual(refs);
  });

  test("snapshot keeps the recorded profile (#93)", async () => {
    await openWith({ persistent: true });
    const snap = { url: "https://x", title: "X", tree: [], refs: [] };
    await cmdSnapshot({ ...ctx(), connect: async () => fakeClient({ evaluate: () => snap }) }, {});
    expect((await loadState(session))?.profile).toBe(join(tmp, ".bowser", "profiles", session));
  });

  for (const empty of ["", "   "]) {
    test(`--profile=${JSON.stringify(empty)} is a usage error before any daemon is reached`, async () => {
      const err = await openWith({ profile: empty }).then(
        () => null,
        (e: Error) => e,
      );
      expect(err?.message).toMatch(/^usage: /);
      expect(err?.message).toContain("--profile");
    });
  }

  test("an empty --profile never reaches the connector", async () => {
    let connected = false;
    const connect: CommandContext["connect"] = async () => {
      connected = true;
      return fakeClient({});
    };
    await findCommand("open")!
      .run({ ...ctx(), connect }, { positional: [], flags: { profile: "" } })
      .catch(() => {});
    expect(connected).toBe(false);
  });

  test("a conflicting --profile leaves no new directory behind", async () => {
    const dir = join(tmp, "never-created-profile");
    await openWith({ profile: dir }, { profile: "/elsewhere" }).catch(() => {});
    expect(existsSync(dir)).toBe(false);
  });

  test("a running daemon with a different store is a usage error, before any navigation", async () => {
    const err = await openWith({ persistent: true }, { profile: "/elsewhere" }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`usage: session '${session}' is already open with a different profile; run 'bowser close' first`);
  });

  test("a running ephemeral daemon conflicts with --persistent too", async () => {
    const err = await openWith({ persistent: true }, {}).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/^usage: session '.*' is already open with a different profile/);
  });

  test("a running daemon with the same store is reused", async () => {
    const expected = join(tmp, ".bowser", "profiles", session);
    const { out } = await openWith({ persistent: true }, { profile: expected });
    expect(out).toContain("opened https://x");
  });

  test("open without flags reuses a running persistent session", async () => {
    const { out } = await openWith({}, { profile: "/some/profile" });
    expect(out).toContain("opened https://x");
  });

  test("the CLI exits 1 on the different-profile error", async () => {
    // A stand-in daemon on the session's real socket: it answers ping, and
    // reports an ephemeral store on state. The real CLI then refuses --persistent.
    await ensureSessionDir(session);
    const listener = Bun.listen({
      unix: join(sessionDir(session), "sock"),
      socket: lineSocket((s, line) => {
        const req = JSON.parse(line) as { id: number; op: string };
        const result = req.op === "state" ? { url: "about:blank", title: "" } : pkg.version;
        s.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
      }),
    });
    try {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "open", "--persistent", "-s", session], {
        env: { ...process.env, HOME: tmp },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(stderr).toContain(`session '${session}' is already open with a different profile; run 'bowser close' first`);
      expect(code).toBe(1);
    } finally {
      listener.stop(true);
    }
  });

  test("a profile directory that cannot be created fails at once with its path and cause", async () => {
    // A regular file where a parent directory should be: mkdir must fail in
    // the CLI, before a daemon is spawned, not as a startup timeout.
    const blocker = join(tmp, `blocker-${session}`);
    await Bun.write(blocker, "not a directory");
    const target = join(blocker, "profile");
    const t0 = Date.now();
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "open", `--profile=${target}`, "-s", session], {
      env: { ...process.env, HOME: tmp },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(stderr).toContain(target);
    expect(stderr).toMatch(/ENOTDIR|not a directory/i);
    expect(stderr).not.toContain("did not start in time");
    expect(code).toBe(2);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("close leaves the profile directory in place", async () => {
    await openWith({ persistent: true });
    const profile = join(tmp, ".bowser", "profiles", session);
    await Bun.write(join(profile, "Cookies"), "x");
    await cmdClose({ ...ctx(), connect: async () => fakeClient({}) });
    expect(existsSync(sessionDir(session))).toBe(false);
    expect(await Bun.file(join(profile, "Cookies")).text()).toBe("x");
  });
});

describe("goto", () => {
  test("navigates within current session", async () => {
    const c = fakeClient({});
    const out = await cmdGoto({ ...ctx(), connect: async () => c }, "https://y");
    expect(out).toContain("https://y");
    expect(c.calls).toContainEqual(["navigate", ["https://y"]]);
  });
  test("reports the URL the page landed on, not the one asked for (#196)", async () => {
    const text = await cmdGoto({ ...ctx(), connect: async () => redirecting() }, "https://y");
    const json = await cmdGoto({ ...ctx({ json: true }), connect: async () => redirecting() }, "https://y");
    expect(text).toBe("navigated to https://y/landed");
    expect(JSON.parse(json)).toEqual({ ok: true, url: "https://y/landed" });
  });
  test("goto errors when a real URL ends on about:blank", async () => {
    const c = fakeClient({ state: () => ({ url: "about:blank", title: "X" }) });
    await expect(cmdGoto({ ...ctx(), connect: async () => c }, "https://example.com/?q=1")).rejects.toThrow(/did not load/i);
  });
});

// F4 (docs/superpowers/specs/2026-09-27-p1-fixes-design.md): a word past a
// command's declared positionals is an error, not silently dropped.
describe("too many arguments", () => {
  /** A context whose every daemon connection is counted, and refused. */
  function counting() {
    const seen = { connects: 0 };
    const base: Partial<CommandContext> = {
      connect: async () => {
        seen.connects++;
        throw new Error("an arity error must not connect to a daemon");
      },
      readStdin: async () => {
        throw new Error("an arity error must not read stdin");
      },
    };
    return { seen, base };
  }

  for (const c of COMMANDS) {
    const n = c.positional.length;
    test(`${c.name} with ${n + 1} positionals fails with usage:, connects to nothing, exits 1`, async () => {
      const { seen, base } = counting();
      const words = Array.from({ length: n + 1 }, (_, i) => `w${i}`);
      const err = await run(["-s", session, c.name, ...words], base).then(
        () => {
          throw new Error("expected a failure");
        },
        (e: unknown) => e,
      );
      expect((err as Error).message).toBe(`usage: too many arguments for '${c.name}': expected ${n}, received ${n + 1}`);
      expect(seen.connects).toBe(0);
      expect(reportFailure(err).code).toBe(1);
    });
  }

  // #60: a missing required positional is a usage error before the command
  // runs. run() used to pass "" for it, so `select e3` and
  // `localstorage-set k` reached the daemon with an empty value.
  for (const c of COMMANDS) {
    const required = c.positional.filter((p) => p.required).length;
    if (required === 0) continue;
    test(`${c.name} with ${required - 1} positionals fails with its usage, connects to nothing, exits 1`, async () => {
      const { seen, base } = counting();
      const words = Array.from({ length: required - 1 }, (_, i) => `w${i}`);
      const err = await run(["-s", session, c.name, ...words], base).then(
        () => {
          throw new Error("expected a failure");
        },
        (e: unknown) => e,
      );
      expect((err as Error).message).toBe(`usage: bowser ${usageOf(c)}`);
      expect(seen.connects).toBe(0);
      expect(reportFailure(err).code).toBe(1);
    });
  }

  test("select e3 and localstorage-set k name their usage", async () => {
    const { base } = counting();
    await expect(run(["-s", session, "select", "e3"], base)).rejects.toThrow("usage: bowser select <ref> <value>");
    await expect(run(["-s", session, "localstorage-set", "k"], base)).rejects.toThrow("usage: bowser localstorage-set <key> <value>");
  });

  // An empty word is a value, as in playwright-cli (measured, 0.1.13):
  // `select e2 ""`, `fill e3 ""` and `localstorage-set k ""` all run there.
  test("an explicitly empty value still runs: select, fill, localstorage-set", async () => {
    await seedRefs();
    const c = fakeClient({ evaluate: resolving({ e2: "input", e3: "select" }), select: () => true });
    const base = { connect: async () => c };
    expect(await run(["select", "e3", ""], base)).toContain(`selected e3 -> ""`);
    expect(c.calls).toContainEqual(["select", ["select", "", "d1"]]);
    expect(await run(["fill", "e2", ""], base)).toContain("filled e2");
    expect(await run(["-s", session, "localstorage-set", "k", ""], base)).toContain("set k");
    expect(c.calls).toContainEqual(["evaluate", [storageSetScript("localStorage", "k", "")]]);
  });

  test("words after -- still count: fill e1 -- a b is too many", async () => {
    const { seen, base } = counting();
    await expect(run(["-s", session, "fill", "e1", "--", "a", "b"], base)).rejects.toThrow("usage: too many arguments for 'fill': expected 2, received 3");
    expect(seen.connects).toBe(0);
  });

  test("the declared count still runs: eval with one expression reaches the daemon", async () => {
    const c = fakeClient({ evaluate: () => 2 });
    expect(await run(["-s", session, "eval", "1 + 1"], { connect: async () => c })).toContain("2");
  });

  // The entry starts the MCP server before run() would see the word, so it
  // is spawned as the CLI runs, like the F1 help test.
  test("bowser mcp extra fails with usage: and exit 1, starting no server", async () => {
    const proc = Bun.spawn({
      cmd: [process.execPath, join(import.meta.dir, "../src/cli.ts"), "mcp", "extra"],
      env: { ...process.env, HOME: tmp, FORCE_COLOR: "0" },
      // A pipe held open: a started MCP server would wait on it forever.
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 5_000);
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    clearTimeout(timer);
    expect(stderr.trim()).toBe("bowser: usage: too many arguments for 'mcp': expected 0, received 1");
    expect(code).toBe(1);
  }, 15_000);
});

// F15: a URL without a scheme gets one before the daemon sees it.
describe("URL normalization in open and goto", () => {
  const table: Array<[string, string]> = [
    ["example.com", "https://example.com"],
    ["example.com/path?q=1", "https://example.com/path?q=1"],
    ["example.com:8080", "https://example.com:8080"],
    ["localhost:3000/x", "http://localhost:3000/x"],
    ["localhost", "http://localhost"],
    ["127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["[::1]:3000/a", "http://[::1]:3000/a"],
    ["http://example.com/", "http://example.com/"],
    ["https://localhost:3000/", "https://localhost:3000/"],
    ["about:blank", "about:blank"],
    ["data:text/html,<p>hi</p>", "data:text/html,<p>hi</p>"],
    ["file:///tmp/x.html", "file:///tmp/x.html"],
    ["blob:https://example.com/abc", "blob:https://example.com/abc"],
  ];
  for (const cmd of ["open", "goto"] as const) {
    for (const [typed, sent] of table) {
      test(`${cmd} ${typed} navigates to ${sent} and replies with it`, async () => {
        const c = fakeClient({});
        const out = await run(["-s", session, cmd, typed], { connect: async () => c });
        expect(c.calls.filter(([op]) => op === "navigate")).toEqual([["navigate", [sent]]]);
        expect(out).toContain(sent);
      });
    }
  }
});

// #368: WebKit starts the app registered for such a scheme and never answers the navigation.
describe("a URL that opens no page is refused before any browser starts", () => {
  const refused: Array<[string, string]> = [
    ["mailto:someone@example.com", "mailto:"],
    [" MAILTO:someone@example.com", "mailto:"],
    ["tel:5551234", "tel:"],
    ["zoommtg://zoom.us/join", "zoommtg:"],
    ["javascript:void 0", "javascript:"],
  ];
  for (const cmd of ["open", "goto", "markdown"]) {
    for (const [typed, scheme] of refused) {
      test(`${cmd} ${typed}`, async () => {
        let connected = false;
        const connect = async () => {
          connected = true;
          return fakeClient({});
        };
        const err = await run(["-s", cmd === "markdown" ? "default" : session, cmd, typed], { connect }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UserError);
        expect((err as Error).message).toBe(`usage: '${scheme}' addresses open no page; bowser opens http, https, file, data, about and blob`);
        expect(connected).toBe(false);
      });
    }
  }
});

describe("open (assertNavigated guard)", () => {
  test("open errors when a real URL ends on about:blank", async () => {
    const c = fakeClient({ state: () => ({ url: "about:blank", title: "" }) });
    await expect(cmdOpen({ ...ctx(), connect: async () => c }, "https://example.com/?q=1")).rejects.toThrow(/did not load/i);
  });

  test("open does NOT throw when the URL resolves correctly", async () => {
    const c = fakeClient({ state: () => ({ url: "https://example.com/?q=1", title: "T" }) });
    const out = await cmdOpen({ ...ctx(), connect: async () => c }, "https://example.com/?q=1");
    expect(out).toContain("https://example.com/?q=1");
  });
});

describe("snapshot", () => {
  const snap = {
    url: "https://x",
    title: "X",
    tree: [{ role: "link", name: "Home", ref: "e1", props: { url: "/" }, children: [] }],
    refs: [{ id: "e1", role: "link", name: "Home", tag: "a" }],
  };
  const yaml = "### Page\n- Page URL: https://x\n- Page Title: X\n### Snapshot\n" + '```yaml\n- link "Home" [ref=e1]:\n  - /url: /\n```';

  test("prints the page wrapper around the aria-tree YAML", async () => {
    const c = fakeClient({ evaluate: () => snap });
    const out = await cmdSnapshot({ ...ctx(), connect: async () => c }, {});
    expect(out).toBe(yaml);
  });
  test("--filename writes the printed text and prints 'wrote <path>'", async () => {
    const file = join(tmp, `snap-${Date.now()}.md`);
    const c = fakeClient({ evaluate: () => snap });
    const out = await cmdSnapshot({ ...ctx(), connect: async () => c }, { filename: file });
    expect(out).toBe(`wrote ${file}`);
    expect(await Bun.file(file).text()).toBe(yaml + "\n");
  });
  test("--filename with a relative path writes under the cwd and reports the absolute path (F37)", async () => {
    const origCwd = process.cwd();
    process.chdir(tmp);
    try {
      const c = fakeClient({ evaluate: () => snap });
      const out = await cmdSnapshot({ ...ctx(), connect: async () => c }, { filename: "snap-rel.md" });
      const abs = join(realpathSync(tmp), "snap-rel.md");
      expect(out).toBe(`wrote ${abs}`);
      expect(await Bun.file(abs).text()).toBe(yaml + "\n");
    } finally {
      process.chdir(origCwd);
    }
  });
  test("--json prints { snapshot: <tree> } only", async () => {
    const c = fakeClient({ evaluate: () => snap });
    const out = await cmdSnapshot({ ...ctx({ json: true }), connect: async () => c }, {});
    expect(JSON.parse(out)).toEqual({ snapshot: '- link "Home" [ref=e1]:\n  - /url: /' });
  });
  // F38: the reply has screenshot's shape, and the file is always the text.
  test("--json --filename answers {ok, filename}; the file holds the ### Page text", async () => {
    const file = join(tmp, `snap-json-${Date.now()}.md`);
    const c = fakeClient({ evaluate: () => snap });
    const out = await cmdSnapshot({ ...ctx({ json: true }), connect: async () => c }, { filename: file });
    expect(JSON.parse(out)).toEqual({ ok: true, filename: file });
    expect(await Bun.file(file).text()).toBe(yaml + "\n");
  });
  test("--json --filename: the dialogs go in the reply, the Modal state lines in the file", async () => {
    const dismissed = {
      type: "confirm" as const,
      message: "sure?",
      state: "dismissed" as const,
      unanswered: true as const,
    };
    const file = join(tmp, `snap-json-dlg-${Date.now()}.md`);
    const c = fakeClient({ evaluate: () => snap }, { dialogs: [dismissed] });
    const out = await cmdSnapshot({ ...ctx({ json: true }), connect: async () => c }, { filename: file });
    expect(JSON.parse(out)).toEqual({
      ok: true,
      filename: file,
      dialogs: [{ type: "confirm", message: "sure?", state: "dismissed" }],
    });
    expect(await Bun.file(file).text()).toContain(
      '### Modal state\n- ["confirm" dialog with message "sure?"]: dismissed (run dialog-accept before the action to accept it)\n### Snapshot',
    );
  });
});

describe("close", () => {
  /** Process facts a test controls. The default refuses to signal anything —
   *  a test that expects a kill must say so. `graceMs` is small so the
   *  give-up path does not spend the real grace period twice. */
  const procOps = (o: Partial<ProcessOps> = {}): ProcessOps => ({
    alive: () => false,
    ours: async () => false,
    term: () => {
      throw new Error("term must not be called");
    },
    graceMs: 20,
    ...o,
  });

  /** A daemon that cannot be reached — the case the whole ticket is about. */
  const unreachable = async () => {
    throw new Error("no daemon");
  };

  test("clears state", async () => {
    const c = fakeClient({});
    const out = await cmdClose({ ...ctx(), connect: async () => c });
    expect(out).toContain(`closed session '${session}'`);
  });

  test("closes the session named by the positional, not --session default", async () => {
    const c = fakeClient({});
    // Seed 'dog1' with non-empty state and leave ctx()'s random session absent.
    await saveState({ name: "dog1", url: "u", title: "t", refs: [], updatedAt: 1 });
    const out = await cmdClose({ ...ctx(), connect: async () => c }, { name: "dog1" });
    expect(out).toContain("closed session 'dog1'");
    // 'dog1' is gone from disk; ctx's session was never touched.
    expect(existsSync(sessionDir("dog1"))).toBe(false);
    expect(await loadState(session)).toBeNull();
  });

  test("removes the session directory", async () => {
    await saveState({ name: session, url: "u", title: "t", refs: [], updatedAt: 1 });
    expect(existsSync(sessionDir(session))).toBe(true);
    await cmdClose({ ...ctx(), connect: async () => fakeClient({}) });
    expect(existsSync(sessionDir(session))).toBe(false);
  });

  test("says a session that never existed is not open (ET-28)", async () => {
    const out = await closeOne({ ...ctx(), connect: unreachable }, "never-existed", procOps());
    expect(out).toBe("session 'never-existed' is not open");
  });

  test("ends an unreachable daemon that is ours", async () => {
    await ensureSessionDir(session);
    await Bun.write(pidPath(session), "4242");
    let termed = false;
    const out = await closeOne(
      { ...ctx(), connect: unreachable },
      session,
      procOps({
        alive: () => !termed,
        ours: async () => true,
        term: () => {
          termed = true;
        },
      }),
    );
    expect(termed).toBe(true);
    expect(out).toContain("ended unreachable daemon 4242");
    expect(existsSync(sessionDir(session))).toBe(false);
  });

  test("in an unwritable session directory, stops the daemon and names the directory it could not remove (ET-60)", async () => {
    await ensureSessionDir(session);
    await Bun.write(pidPath(session), "4242");
    await chmod(sessionDir(session), 0o555);
    let termed = false;
    try {
      const err = await closeOne(
        { ...ctx(), connect: unreachable },
        session,
        procOps({
          alive: () => !termed,
          ours: async () => true,
          term: () => {
            termed = true;
          },
        }),
      ).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(termed).toBe(true);
      expect(err?.message).toBe(
        `close: session '${session}' is stopped, but ${sessionDir(session)} could not be removed: ENOTEMPTY: directory not empty, rm '${sessionDir(session)}'; make it writable, then run 'bowser close -s ${session}' again`,
      );
    } finally {
      await chmod(sessionDir(session), 0o755);
    }
  });

  test("never signals, nor writes off, a live pid it cannot identify", async () => {
    await ensureSessionDir(session);
    await Bun.write(pidPath(session), "4242");
    // procOps()'s term throws, so reaching it fails the test rather than
    // quietly killing a stranger. Nor may close assume the number was reused
    // and report the session closed: that is the same lie in a smaller case.
    const call = closeOne(
      { ...ctx(), connect: unreachable },
      session,
      procOps({
        alive: () => true,
      }),
    );
    await expect(call).rejects.toThrow(/does not look like a bowser daemon/);
    expect(existsSync(sessionDir(session))).toBe(true);
  });

  test("refuses to delete a session that was reopened while closing", async () => {
    await ensureSessionDir(session);
    await Bun.write(pidPath(session), "4242");
    // The daemon acknowledges the shutdown, and a concurrent `open` starts a
    // replacement before the directory is removed. Deleting it now would take
    // the newcomer's socket with it and orphan the very process this command
    // exists to end.
    const replaced = fakeClient({
      shutdown: async () => {
        await Bun.write(pidPath(session), "9999");
      },
    });
    const call = closeOne(
      { ...ctx(), connect: async () => replaced },
      session,
      procOps({
        alive: (pid) => pid === 9999,
      }),
    );
    await expect(call).rejects.toThrow(/reopened while closing \(pid 9999\)/);
    expect(existsSync(sessionDir(session))).toBe(true);
  });

  test("fails, and keeps the directory, when the daemon will not die", async () => {
    await ensureSessionDir(session);
    await Bun.write(pidPath(session), "4242");
    const call = closeOne(
      { ...ctx(), connect: unreachable },
      session,
      procOps({
        alive: () => true,
        ours: async () => true,
        term: () => {},
      }),
    );
    await expect(call).rejects.toThrow(/pid 4242.*still running/);
    expect(existsSync(sessionDir(session))).toBe(true);
  });

  test("refuses a session name that escapes the sessions root", async () => {
    // Before the directory was removed recursively this name only misplaced a
    // state file. `bowser -s ../../Documents close` must not resolve outside
    // ~/.bowser/sessions, let alone delete what it finds there.
    const victim = join(tmp, "victim");
    await mkdir(victim, { recursive: true });
    const call = cmdClose({ ...ctx(), connect: unreachable }, { name: "../../victim" });
    await expect(call).rejects.toThrow(/session name/);
    expect(existsSync(victim)).toBe(true);
  });

  test("refuses a session name with spaces or a leading dash", () => {
    // `ps` prints a display line, not argv. A session named `--daemon victim`
    // would run as `bowser --daemon --daemon victim`, which reads exactly like
    // the daemon for `victim`, and `close victim` could then signal it.
    for (const name of ["--daemon victim", "team one", "-x"]) {
      expect(() => sessionDir(name)).toThrow(/session name/);
    }
  });

  // Each test gets its own HOME: --all closes whatever else is there.
  describe("--all", () => {
    beforeEach(async () => {
      process.env.HOME = await mkdtemp(join(tmp, "all-"));
    });
    afterEach(() => {
      process.env.HOME = tmp;
    });
    const closedIn = (text: string) => /closed \d+ sessions?: ([^;\n]+)/.exec(text)?.[1]?.split(", ").sort();

    // Names made before the naming rule existed still sit under the sessions
    // root. `sessionDir` refuses them, and so did `close --all`, leaving them
    // behind forever.
    test("--all removes a directory whose name predates the naming rule", async () => {
      const legacy = join(sessionsRoot(), " m11-1 m12-2");
      await mkdir(legacy, { recursive: true });
      await Bun.write(join(legacy, "state.json"), "{}");
      const out = await cmdClose({ ...ctx(), connect: unreachable }, { all: true });
      expect(out).toBe("closed 1 session:  m11-1 m12-2");
      expect(existsSync(legacy)).toBe(false);
    });

    // ET-28, Greptile on #215: an empty one was never a session either.
    test("--all removes an empty directory whose name predates the naming rule without listing it", async () => {
      const legacy = join(sessionsRoot(), " m13-1");
      await mkdir(legacy, { recursive: true });
      expect(await cmdClose({ ...ctx(), connect: unreachable }, { all: true })).toBe("no sessions to close");
      expect(existsSync(legacy)).toBe(false);
    });

    // F35: a directory whose name is now too long for this HOME (left by an
    // older bowser, whose daemon could not claim it) is still listed as dead,
    // and close and close --all still remove it.
    test("close, list and close --all handle a directory whose name is too long for this HOME", async () => {
      const prevHome = process.env.HOME;
      process.env.HOME = await longHome(tmp, 900);
      try {
        const name = "n".repeat(maxSessionNameLength() + 5);
        const dir = join(sessionsRoot(), name);
        await mkdir(dir);
        expect(await cmdList({ ...ctx({ json: true }), connect: unreachable })).toBe("[]");
        expect(await cmdClose({ ...ctx(), connect: unreachable }, { name })).toBe(`session '${name}' is not open`);
        expect(existsSync(dir)).toBe(false);
        await mkdir(dir);
        expect(await cmdClose({ ...ctx(), connect: unreachable }, { all: true })).toBe("no sessions to close");
        expect(existsSync(dir)).toBe(false);
      } finally {
        process.env.HOME = prevHome;
      }
    });

    test("--all keeps a legacy directory whose recorded pid is alive", async () => {
      // Its daemon can no longer be identified by name, so it is never signalled
      // and its directory stays for a person to deal with.
      const legacy = join(sessionsRoot(), "team one");
      await mkdir(legacy, { recursive: true });
      await Bun.write(join(legacy, "pid"), String(process.pid));
      const call = cmdClose({ ...ctx(), connect: unreachable }, { all: true });
      await expect(call).rejects.toThrow(`- team one: close: pid ${process.pid} recorded for legacy session "team one" is running`);
      expect(existsSync(legacy)).toBe(true);
    });

    test("--all keeps a legacy directory with an unaccounted socket", async () => {
      const legacy = join(sessionsRoot(), "old session");
      await mkdir(legacy, { recursive: true });
      await Bun.write(join(legacy, "sock"), "");
      const call = cmdClose({ ...ctx(), connect: unreachable }, { all: true });
      await expect(call).rejects.toThrow('- old session: close: legacy session "old session" has no pidfile but still has a socket');
      expect(existsSync(legacy)).toBe(true);
    });

    // F31: a session --all could not close fails the command, exit 2, as a
    // single `close` of it does; the rest are still tried and listed.
    test("--all with a session that fails: tries every session, names the reason, exits 2", async () => {
      await saveState({ name: "ok31", url: "x", title: "", refs: [], updatedAt: Date.now() });
      await saveState({ name: "zz31", url: "x", title: "", refs: [], updatedAt: Date.now() });
      await ensureSessionDir("stale31");
      await Bun.write(pidPath("stale31"), "4242");
      const proc = procOps({ alive: (pid) => pid === 4242 });
      for (const json of [false, true]) {
        if (!existsSync(sessionDir("zz31"))) await saveState({ name: "zz31", url: "x", title: "", refs: [], updatedAt: Date.now() });
        const err = await cmdClose({ ...ctx({ json }), connect: async () => fakeClient({}) }, { all: true }, proc).then(
          () => undefined,
          (e: unknown) => e,
        );
        const msg = (err as Error).message;
        // Under --json too: an error is plain text on stderr, like every other.
        expect(msg).toStartWith("close --all: closed ");
        expect(msg).toContain(
          "; failed 1 session:\n- stale31: close: pid 4242 recorded for session 'stale31' is running but does not look like a bowser daemon",
        );
        expect(closedIn(msg)).toEqual(json ? ["zz31"] : ["ok31", "zz31"]);
        expect(reportFailure(err).code).toBe(2);
        expect(existsSync(sessionDir("zz31"))).toBe(false);
        expect(existsSync(sessionDir("stale31"))).toBe(true);
      }
    });

    test("--all closes every session under the sessions root", async () => {
      // Seed two sessions on disk (saveState creates ~/.bowser/sessions/<name>/).
      await saveState({ name: "a", url: "x", title: "", refs: [], updatedAt: Date.now() });
      await saveState({ name: "b", url: "y", title: "", refs: [], updatedAt: Date.now() });
      const c = fakeClient({});
      const out = await cmdClose({ ...ctx(), connect: async () => c }, { all: true });
      expect(out).toStartWith("closed 2 sessions: ");
      expect(closedIn(out)).toEqual(["a", "b"]);
      // and left nothing behind
      expect(existsSync(sessionDir("a"))).toBe(false);
      expect(existsSync(sessionDir("b"))).toBe(false);
    });
  });
});

// The one check standing between a stale pidfile and a signal sent to an
// unrelated process. Refusals first: an over-eager match is the damaging
// direction, and a missed one only leaks a daemon of ours.
describe("looksLikeOurDaemon", () => {
  test("refuses a pid that no longer exists (ps prints nothing)", () => {
    expect(looksLikeOurDaemon("", "sess")).toBe(false);
  });
  test("refuses a process that is not a daemon", () => {
    expect(looksLikeOurDaemon("bun test tests/commands.test.ts sess", "sess")).toBe(false);
  });
  test("refuses a stranger that happens to take --daemon and the same name", () => {
    expect(looksLikeOurDaemon("other-service --daemon sess", "sess")).toBe(false);
  });
  test("refuses a session name that is not the marker's own argument", () => {
    expect(looksLikeOurDaemon("bun /b/src/daemon/main.ts other sess", "sess")).toBe(false);
  });
  test("refuses an unrelated executable or daemon path", () => {
    expect(looksLikeOurDaemon("/usr/local/bin/not-bowser-helper --daemon sess", "sess")).toBe(false);
    expect(looksLikeOurDaemon(`${process.execPath} /tmp/daemon/main.ts sess`, "sess")).toBe(false);
    expect(looksLikeOurDaemon(`${process.execPath} /tmp/not-bowser-helper --daemon sess`, "sess")).toBe(false);
  });
  test("refuses a daemon serving a different session", () => {
    expect(looksLikeOurDaemon("bun /b/src/daemon/main.ts other", "sess")).toBe(false);
  });
  test("refuses a session name that is only a substring of an argument", () => {
    expect(looksLikeOurDaemon("bun /b/src/daemon/main.ts abc", "ab")).toBe(false);
  });
  test("accepts the source form", () => {
    const main = Bun.fileURLToPath(new URL("../src/daemon/main.ts", import.meta.url));
    expect(looksLikeOurDaemon(`${process.execPath} ${main} sess`, "sess")).toBe(true);
  });
  test("accepts the source form when bun's own path has a space (#156)", () => {
    const orig = process.execPath;
    Object.defineProperty(process, "execPath", {
      value: "/Users/John Smith/.bun/bin/bun",
      configurable: true,
      writable: true,
    });
    try {
      expect(looksLikeOurDaemon("/Users/John Smith/.bun/bin/bun /x/src/daemon/main.ts sess", "sess")).toBe(true);
      expect(looksLikeOurDaemon("/Users/John Smith/.bun/bin/bun /x/src/daemon/main.ts other", "sess")).toBe(false);
      expect(looksLikeOurDaemon("/Users/John Smith/.bun/bin/bun /tmp/daemon/main.ts sess", "sess")).toBe(false);
    } finally {
      Object.defineProperty(process, "execPath", { value: orig, configurable: true, writable: true });
    }
  });
  test("accepts the compiled form", () => {
    expect(looksLikeOurDaemon("/usr/local/bin/bowser --daemon sess", "sess")).toBe(true);
    expect(looksLikeOurDaemon(`/different/Cellar/bowser/9.9.9/bin/bowser --daemon sess`, "sess")).toBe(true);
    // Release assets keep their platform suffix unless the user renames them.
    expect(looksLikeOurDaemon("/Users/x/Downloads/bowser-macos-arm64 --daemon sess", "sess")).toBe(true);
  });
});

// The upg lock waits only for a holder this accepts (ET-35, #152).
describe("looksLikeBowser", () => {
  test("accepts a checkout, the npm bin, the bowser link and a release binary", () => {
    for (const line of [
      "bun src/cli.ts eval 1",
      "bun run src/cli.ts eval 1",
      "/opt/bun /g/node_modules/@drakulavich/bowser-cli/src/cli.ts mcp",
      "/Users/John Smith/.bun/bin/bun /Users/John Smith/repo/src/cli.ts open",
      "bun /Users/x/.bun/bin/bowser open",
      "bun /p/node_modules/.bin/bowser mcp",
      "/Users/John Smith/.bun/bin/bun /Users/John Smith/.bun/bin/bowser open",
      "/usr/local/bin/bowser-macos-arm64 eval 1",
    ])
      expect([line, looksLikeBowser(line)]).toEqual([line, true]);
  });
  test("refuses other processes", () => {
    for (const line of [
      "",
      "sleep 300",
      "bun test",
      "bun /x/not-bowser.ts",
      "bun /x/src/cli.tsx",
      "/usr/bin/bowserx",
      "node app.js bowser",
      "grep bowser-cli /x/log",
      "node app.js /tmp/bin/bowser",
      "vim src/cli.ts",
      "bun app.js /tmp/bin/bowser",
    ]) {
      expect([line, looksLikeBowser(line)]).toEqual([line, false]);
    }
  });
});

describe("list", () => {
  /** Session directories on disk, one live and two not. */
  async function seedSessions(): Promise<void> {
    for (const n of ["live-a", "dead-b", "dead-c"]) await ensureSessionDir(n);
  }

  /** A connector that answers only for the sessions named. */
  const only = (live: string[]) => async (session: string) => {
    if (!live.includes(session)) throw new Error("connect: no daemon");
    return fakeClient({});
  };

  test("returns string output (sessions or empty)", async () => {
    const out = await cmdList(ctx());
    expect(typeof out).toBe("string");
  });

  test("omits a session whose daemon does not answer", async () => {
    await seedSessions();
    const out = await cmdList({ ...ctx(), connect: only(["live-a"]) });
    expect(out.split("\n").filter(Boolean).sort()).toEqual(["live-a"]);
  });

  test("includes every session whose daemon answers", async () => {
    await seedSessions();
    const out = await cmdList({ ...ctx(), connect: only(["live-a", "dead-c"]) });
    expect(out.split("\n").filter(Boolean).sort()).toEqual(["dead-c", "live-a"]);
  });

  test("--json carries the same filtered set", async () => {
    await seedSessions();
    const out = await cmdList({ ...ctx(), json: true, connect: only(["live-a"]) });
    expect(JSON.parse(out)).toEqual([{ name: "live-a", answering: true }]);
  });

  // ET-64: a live daemon of ours that does not answer is listed, marked, with close as the way out.
  describe("a live daemon that does not answer", () => {
    const mute = "et64-mute";
    let holder: ReturnType<typeof Bun.spawn> | undefined;
    beforeEach(async () => {
      await seedSessions();
      await ensureSessionDir(mute);
      holder = await holdSession(mute);
      await Bun.write(pidPath(mute), String(holder.pid));
    });
    afterEach(async () => {
      holder?.kill();
      await holder?.exited;
      await rm(sessionDir(mute), { recursive: true, force: true });
    });

    test("text marks it", async () => {
      const out = await cmdList({ ...ctx(), connect: only(["live-a"]) });
      expect(out.split("\n").filter(Boolean).sort()).toEqual([`${mute} (not answering; run 'bowser close -s ${mute}')`, "live-a"]);
    });

    test("--json gives it answering: false", async () => {
      const out = await cmdList({ ...ctx(), json: true, connect: only(["live-a"]) });
      const rows = (JSON.parse(out) as { name: string; answering: boolean }[]).sort((a, b) => a.name.localeCompare(b.name));
      expect(rows).toEqual([
        { name: mute, answering: false },
        { name: "live-a", answering: true },
      ]);
    });
  });
});

describe("cmdClick", () => {
  test("resolves ref and clicks selector", async () => {
    await cmdOpen({ ...ctx(), connect: async () => fakeClient({}) }, "https://example.com");
    const snapC = fakeClient({
      evaluate: () => ({
        url: "https://example.com/",
        title: "Example",
        tree: [],
        refs: [{ id: "e1", role: "button", name: "Go", tag: "button" }],
        doc: "d1",
      }),
    });
    // Use cmdSnapshot (new name) for setup
    await cmdSnapshot({ ...ctx(), connect: async () => snapC }, {});

    let clicked: string | undefined;
    const clickC = fakeClient({
      click: (s) => {
        clicked = s;
      },
      evaluate: resolving({ e1: "html > body > button" }),
    });
    const out = await cmdClick({ ...ctx({ json: true }), connect: async () => clickC }, "e1");
    expect(clicked).toBe("html > body > button");
    expect(JSON.parse(out).ref).toBe("e1");
  });

  test("unknown ref throws helpful error", async () => {
    await cmdOpen({ ...ctx(), connect: async () => fakeClient({}) }, "https://example.com");
    await expect(cmdClick({ ...ctx() }, "e99")).rejects.toThrow(/not found/);
  });
});

describe("cmdFill", () => {
  test("clicks, clears, and types", async () => {
    await cmdOpen({ ...ctx(), connect: async () => fakeClient({}) }, "https://example.com");
    const snapC = fakeClient({
      evaluate: () => ({
        url: "https://example.com/",
        title: "Example",
        tree: [],
        refs: [{ id: "e1", role: "textbox", name: "Email", tag: "input" }],
        doc: "d1",
      }),
    });
    await cmdSnapshot({ ...ctx(), connect: async () => snapC }, {});

    let clicked = false;
    let typed: string | undefined;
    const fillC = fakeClient({
      click: () => {
        clicked = true;
      },
      type: (t) => {
        typed = t;
      },
      evaluate: resolving({ e1: "html > body > input" }),
    });
    await cmdFill({ ...ctx({ json: true }), connect: async () => fillC }, "e1", "bun@bowser.dev");
    expect(clicked).toBe(true);
    expect(typed).toBe("bun@bowser.dev");
  });
});

// Wave-2 action command tests — use the shared tmp HOME from beforeAll above.
// seedRefs() writes to session "default"; each test uses its own session via ctx()
// which has its own random session name — we seed "default" just to satisfy
// loadState for the ref-lookup tests (those commands load state by ctx.session,
// so we need to seed the right session name).

describe("click", () => {
  test("dispatches click on selector", async () => {
    // Seed state for the current session so resolveRef works.
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e1", role: "link", name: "Home", tag: "a" }],
      doc: "d1",
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e1: "a" }) });
    const out = await cmdClick({ ...ctx(), connect: async () => c }, "e1");
    expect(out).toContain("clicked e1");
    expect(c.calls).toContainEqual(["click", ["a", "d1"]]);
  });
});

describe("--json of every ref command names the element (#117)", () => {
  const REFS = [
    { id: "e1", role: "link", name: "Home", tag: "a" },
    { id: "e2", role: "textbox", name: "Email", tag: "input" },
    { id: "e3", role: "combobox", name: "Color", tag: "select" },
    { id: "e4", role: "checkbox", name: "Agree", tag: "input" },
  ];
  for (const [argv, expected] of [
    [["click", "e1"], { ok: true, ref: "e1", element: { role: "link", name: "Home" }, url: "" }],
    [["fill", "e2", "hi"], { ok: true, ref: "e2", element: { role: "textbox", name: "Email" } }],
    [["hover", "e1"], { ok: true, ref: "e1", element: { role: "link", name: "Home" }, changed: true }],
    [["select", "e3", "red"], { ok: true, ref: "e3", element: { role: "combobox", name: "Color" }, value: "red" }],
    [["check", "e4"], { ok: true, ref: "e4", element: { role: "checkbox", name: "Agree" } }],
    [["uncheck", "e4"], { ok: true, ref: "e4", element: { role: "checkbox", name: "Agree" } }],
  ] as const) {
    test(`bowser --json ${argv.join(" ")}`, async () => {
      await saveState({ name: session, url: "https://x", title: "X", refs: REFS, doc: "d1", updatedAt: Date.now() });
      const c = fakeClient({ evaluate: () => "sel" });
      const out = await run(["-s", session, "--json", ...argv], { connect: async () => c });
      expect(JSON.parse(out)).toEqual(expected);
    });
  }
});

describe("fill", () => {
  test("clicks, clears, types", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e2", role: "textbox", name: "Email", tag: "input" }],
      doc: "d1",
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e2: "input" }) });
    await cmdFill({ ...ctx(), connect: async () => c }, "e2", "hi");
    const ops = c.calls.map((cl) => cl[0]);
    expect(ops).toEqual(["resolve", "evaluate", "click", "evaluate", "type"]);
  });

  // F13, F14: the page script fill already sends reports what it found; the
  // command refuses or skips the typing from that answer alone.
  const SECRET = "tomorrow-S3cr3t";
  const answering = (answer: unknown) => {
    const resolve = resolving({ e2: "input" });
    return (expr: string): unknown => (resolvedId(expr) === "e2" ? resolve(expr) : answer);
  };
  const fillWith = async (answer: unknown, text = SECRET) => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e2", role: "textbox", name: "Email", tag: "input" }],
      doc: "d1",
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: answering(answer) });
    const result = await cmdFill({ ...ctx(), connect: async () => c }, "e2", text).then(
      (out) => ({ out, err: undefined }),
      (err: Error) => ({ out: undefined, err }),
    );
    return { ...result, ops: c.calls.map((cl) => cl[0]) };
  };

  for (const why of ["disabled", "readonly"] as const) {
    test(`a ${why} element is refused before typing, exit 1`, async () => {
      const { err, ops } = await fillWith({ outcome: why, type: "text" });
      expect(err?.message).toBe(`ref 'e2' is not an editable element (${why})`);
      expect(reportFailure(err).code).toBe(1);
      expect(ops).toEqual(["resolve", "evaluate", "click", "evaluate"]);
    });
  }

  test("text that is not a number is refused on type=number, exit 1, without the text", async () => {
    const { err, ops } = await fillWith({ outcome: "nan", type: "number" });
    expect(err?.message).toBe("ref 'e2' needs a number (input[type=number])");
    expect(reportFailure(err).code).toBe(1);
    expect(ops).not.toContain("type");
  });

  test("a value a date-like input does not keep is refused, exit 1, without the text", async () => {
    const { err, ops } = await fillWith({ outcome: "rejected", type: "date" });
    expect(err?.message).toBe("ref 'e2' did not accept the value for input[type=date]");
    expect(err?.message).not.toContain(SECRET);
    expect(reportFailure(err).code).toBe(1);
    expect(ops).not.toContain("type");
  });

  test("a value the page set itself is not typed again", async () => {
    const { out, ops } = await fillWith({ outcome: "set", type: "date" }, "2024-01-02");
    expect(out).toBe('filled e2 (textbox "Email")');
    expect(ops).toEqual(["resolve", "evaluate", "click", "evaluate"]);
  });

  test("a color input is hovered, which waits for it as a click does, not clicked: that opens the macOS colour picker (#378)", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e2", role: "textbox", name: "Colour", tag: "input" }],
      doc: "d1",
      updatedAt: Date.now(),
    });
    const answer = answering({ outcome: "set", type: "color" });
    const c = fakeClient({ evaluate: (expr) => (expr === opensColorPicker("input") ? true : answer(expr)) });
    expect(await cmdFill({ ...ctx(), connect: async () => c }, "e2", "#00ff00")).toBe('filled e2 (textbox "Colour")');
    expect(c.calls.map((cl) => cl[0])).toEqual(["resolve", "evaluate", "hover", "evaluate"]);
    expect(c.calls[2]).toEqual(["hover", ["input", "d1"]]);
  });

  test("the page script carries the text, and its failure does not echo it", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e2", role: "textbox", name: "Email", tag: "input" }],
      doc: "d1",
      updatedAt: Date.now(),
    });
    const resolve = resolving({ e2: "input" });
    const c = fakeClient({
      evaluate: (expr) => {
        if (resolvedId(expr) === "e2") return resolve(expr);
        if (expr === opensColorPicker("input")) return false;
        throw new Error(`evaluate failed: ${expr}`);
      },
    });
    const err = await cmdFill({ ...ctx(), connect: async () => c }, "e2", SECRET).catch((e: Error) => e);
    expect(c.calls).toContainEqual(["evaluate", [fillScript("input", SECRET, "d1")]]);
    expect((err as Error).message).not.toContain(SECRET);
  });
});

describe("type", () => {
  test("types into focused element", async () => {
    const c = fakeClient({});
    await cmdType({ ...ctx(), connect: async () => c }, "abc");
    expect(c.calls).toContainEqual(["type", ["abc"]]);
  });

  const SECRET = "hunter2-S3cr3t!";

  test("the plain answer counts characters and does not echo the text", async () => {
    const out = await cmdType({ ...ctx(), connect: async () => fakeClient({}) }, SECRET);
    expect(out).toBe(`typed ${[...SECRET].length} characters`);
    expect(out).not.toContain(SECRET);
  });

  test("one character is singular", async () => {
    expect(await cmdType({ ...ctx(), connect: async () => fakeClient({}) }, "x")).toBe("typed 1 character");
  });

  test("the count is code points, not UTF-16 units", async () => {
    // "👍" is one code point and two UTF-16 units.
    expect(await cmdType({ ...ctx(), connect: async () => fakeClient({}) }, "👍")).toBe("typed 1 character");
    expect(await cmdType({ ...ctx(), connect: async () => fakeClient({}) }, "a👍")).toBe("typed 2 characters");
  });

  test("the --json answer has a length and no text", async () => {
    const out = await cmdType({ ...ctx({ json: true }), connect: async () => fakeClient({}) }, "a👍");
    expect(JSON.parse(out)).toEqual({ ok: true, length: 2 });
    const secret = await cmdType({ ...ctx({ json: true }), connect: async () => fakeClient({}) }, SECRET);
    expect(secret).not.toContain(SECRET);
  });

  test("a failed type does not put the text in the error", async () => {
    const c = fakeClient({
      type: () => {
        throw new Error("operation 'type' timed out after 30000ms");
      },
    });
    const err = await cmdType({ ...ctx(), connect: async () => c }, SECRET).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(SECRET);
  });
});

describe("press", () => {
  test("presses a key", async () => {
    const c = fakeClient({});
    await cmdPress({ ...ctx(), connect: async () => c }, "Enter");
    expect(c.calls).toContainEqual(["press", ["Enter"]]);
  });

  // #55: playwright-cli's key combinations. The key goes to the daemon with
  // its modifiers, ControlOrMeta as Meta (bowser runs on macOS only).
  for (const [input, sent] of [
    ["Shift+Tab", ["Tab", ["Shift"]]],
    ["Control+a", ["a", ["Control"]]],
    ["Meta+ArrowLeft", ["ArrowLeft", ["Meta"]]],
    ["ControlOrMeta+a", ["a", ["Meta"]]],
    ["Shift+Meta+z", ["z", ["Shift", "Meta"]]],
    ["Control+Alt+Shift+Meta+Tab", ["Tab", ["Control", "Alt", "Shift", "Meta"]]],
    ["Shift++", ["+", ["Shift"]]],
    ["+", ["+"]],
    ["Enter", ["Enter"]],
  ] as const) {
    test(`${input} is sent as ${JSON.stringify(sent)}`, async () => {
      const c = fakeClient({});
      const out = await cmdPress({ ...ctx(), connect: async () => c }, input);
      expect(c.calls.filter(([op]) => op === "press")).toEqual([["press", sent as unknown as unknown[]]]);
      expect(out).toContain(`pressed ${input}`);
    });
  }

  for (const [input, message] of [
    ["shift+Tab", `usage: bowser press: unknown modifier 'shift' in 'shift+Tab'; use Shift, Control, Alt, Meta or ControlOrMeta`],
    ["Cmd+a", `usage: bowser press: unknown modifier 'Cmd' in 'Cmd+a'; use Shift, Control, Alt, Meta or ControlOrMeta`],
    ["Shift+Shift+a", `usage: bowser press: modifier 'Shift' repeated in 'Shift+Shift+a'`],
    [
      "F1",
      `usage: bowser press: WebKit cannot press 'F1'; use one character or Enter, Tab, Space, Backspace, Delete, Escape, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home, End, PageUp or PageDown`,
    ],
    [
      "Shift",
      `usage: bowser press: WebKit cannot press 'Shift'; use one character or Enter, Tab, Space, Backspace, Delete, Escape, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home, End, PageUp or PageDown`,
    ],
    [
      "Control+",
      `usage: bowser press: WebKit cannot press ''; use one character or Enter, Tab, Space, Backspace, Delete, Escape, ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home, End, PageUp or PageDown`,
    ],
  ] as const) {
    test(`${input} is a usage error that reaches no daemon`, async () => {
      let connects = 0;
      const err = await cmdPress(
        {
          ...ctx(),
          connect: async () => {
            connects++;
            return fakeClient({});
          },
        },
        input,
      ).then(
        () => {
          throw new Error("expected a failure");
        },
        (e: unknown) => e as Error,
      );
      expect(err.message).toBe(message);
      expect(reportFailure(err).code).toBe(1);
      expect(connects).toBe(0);
    });
  }
});

describe("hover", () => {
  test("hovers a ref", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e1", role: "link", name: "Home", tag: "a" }],
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e1: "a" }) });
    await cmdHover({ ...ctx(), connect: async () => c }, "e1");
    expect(c.calls).toContainEqual(["hover", ["a"]]);
  });

  for (const [changed, text] of [
    [false, "hovered e1; the page did not change within 200 ms (bowser cannot trigger CSS :hover)"],
    [true, "hovered e1"],
  ] as const) {
    test(`a page that ${changed ? "changed" : "did not change"} answers ${JSON.stringify(text)} and "changed": ${changed} (#270)`, async () => {
      await saveState({ name: session, url: "https://x", title: "X", refs: [{ id: "e1", role: "link", name: "Home", tag: "a" }], updatedAt: Date.now() });
      const c = fakeClient({ evaluate: resolving({ e1: "a" }), hover: () => changed });
      expect(await cmdHover({ ...ctx(), connect: async () => c }, "e1")).toBe(text);
      const json = JSON.parse(await cmdHover({ ...ctx(), json: true, connect: async () => c }, "e1"));
      expect(json).toEqual({ ok: true, ref: "e1", element: { role: "link", name: "Home" }, changed });
    });
  }
});

describe("select", () => {
  test("selects a value", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e3", role: "combobox", name: "Color", tag: "select" }],
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e3: "select" }) });
    await cmdSelect({ ...ctx(), connect: async () => c }, "e3", "red");
    expect(c.calls).toContainEqual(["select", ["select", "red"]]);
  });

  // F12: the page answers false when no option's value or label is the text.
  test("no matching option fails with exit 1", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e3", role: "combobox", name: "Color", tag: "select" }],
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e3: "select" }), select: () => false });
    const err = await cmdSelect({ ...ctx(), connect: async () => c }, "e3", "nosuch").catch((e: Error) => e);
    expect((err as Error).message).toBe(`ref 'e3' has no option "nosuch"`);
    expect(reportFailure(err).code).toBe(1);
  });
});

describe("check / uncheck", () => {
  test("check sends check op", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e4", role: "checkbox", name: "Agree", tag: "input" }],
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e4: "input.cb" }) });
    await cmdCheck({ ...ctx(), connect: async () => c }, "e4");
    expect(c.calls).toContainEqual(["check", ["input.cb"]]);
  });
  test("uncheck sends uncheck op", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e4", role: "checkbox", name: "Agree", tag: "input" }],
      updatedAt: Date.now(),
    });
    const c = fakeClient({ evaluate: resolving({ e4: "input.cb" }) });
    await cmdUncheck({ ...ctx(), connect: async () => c }, "e4");
    expect(c.calls).toContainEqual(["uncheck", ["input.cb"]]);
  });
});

describe("F20: click, check, uncheck and select refuse a disabled element, and uncheck a checked radio", () => {
  const REFS = [
    { id: "e1", role: "button", name: "Go", tag: "button" },
    { id: "e4", role: "checkbox", name: "Agree", tag: "input" },
    { id: "e5", role: "radio", name: "Large", tag: "input" },
    { id: "e6", role: "combobox", name: "Size", tag: "select" },
  ];
  beforeEach(async () => {
    await saveState({ name: session, url: "https://x", title: "X", refs: REFS, doc: "d1", updatedAt: Date.now() });
  });

  for (const [name, ref, run, hit] of [
    ["click", "e1", (x: CommandContext) => cmdClick(x, "e1"), true],
    ["check", "e4", (x: CommandContext) => cmdCheck(x, "e4"), "label"],
    ["uncheck", "e4", (x: CommandContext) => cmdUncheck(x, "e4"), "label"],
    ["select", "e6", (x: CommandContext) => cmdSelect(x, "e6", "M"), "label"],
  ] as const) {
    const resolve = resolveRefScript(
      REFS.find((r) => r.id === ref)!,
      { enabled: true, doc: "d1", ...(hit ? { hit } : {}) },
    );
    test(`${name} on a disabled element: exit 1, and the resolve is the only request`, async () => {
      const c = fakeClient({ evaluate: (expr) => (expr === resolve ? { disabled: true } : undefined) });
      const err = await run({ ...ctx(), connect: async () => c }).then(
        (out) => {
          throw new Error(`expected a failure, got ${out}`);
        },
        (e: Error) => e,
      );
      expect(err.message).toBe(`ref '${ref}' is disabled`);
      expect(reportFailure(err).code).toBe(1);
      expect(c.calls).toEqual([["resolve", [resolve]]]);
    });
  }

  test("uncheck on a checked radio: exit 1 with playwright-cli's advice", async () => {
    const c = fakeClient({ evaluate: resolving({ e5: "input.r" }), uncheck: () => false });
    const err = await cmdUncheck({ ...ctx(), connect: async () => c }, "e5").then(
      (out) => {
        throw new Error(`expected a failure, got ${out}`);
      },
      (e: Error) => e,
    );
    expect(err.message).toBe("ref 'e5' is a radio button; select another option in its group to uncheck it");
    expect(reportFailure(err).code).toBe(1);
    expect(c.calls.map(([op]) => op)).toEqual(["resolve", "uncheck"]);
  });

  test("uncheck the page accepts (an unchecked radio included) succeeds", async () => {
    const c = fakeClient({ evaluate: resolving({ e5: "input.r" }), uncheck: () => true });
    expect(await cmdUncheck({ ...ctx(), connect: async () => c }, "e5")).toBe("unchecked e5");
  });
});

describe("actions refuse a ref of the wrong kind", () => {
  // One ref per kind the spec (§5) names, plus non-interactive ones that full-tree
  // snapshots now give refs to.
  const REFS = [
    { id: "e1", role: "listitem", name: "", tag: "li" },
    { id: "e2", role: "checkbox", name: "Agree", tag: "input" },
    { id: "e3", role: "radio", name: "Red", tag: "input" },
    { id: "e4", role: "switch", name: "Dark", tag: "button" },
    { id: "e5", role: "menuitemcheckbox", name: "Bold", tag: "div" },
    { id: "e6", role: "menuitemradio", name: "Left", tag: "div" },
    { id: "e7", role: "combobox", name: "Color", tag: "select" },
    { id: "e8", role: "textbox", name: "Email", tag: "input" },
    { id: "e9", role: "textbox", name: "Notes", tag: "textarea" },
    { id: "e10", role: "searchbox", name: "Search", tag: "input" },
    { id: "e11", role: "spinbutton", name: "Qty", tag: "input" },
    { id: "e12", role: "combobox", name: "City", tag: "input" },
    { id: "e13", role: "generic", name: "", tag: "div", editable: true },
    { id: "e14", role: "paragraph", name: "", tag: "p" },
  ];
  // The selector the page answers for each ref, as liveSelector resolves it.
  const LIVE: Record<string, string> = {
    e1: "li",
    e2: "input.cb",
    e3: "input.r",
    e4: "button.s",
    e5: "div.mc",
    e6: "div.mr",
    e7: "select",
    e8: "input.t",
    e9: "textarea",
    e10: "input.q",
    e11: "input.n",
    e12: "input.l",
    e13: "div.ce",
    e14: "p",
  };

  let connected: boolean;
  let c: ReturnType<typeof fakeClient>;
  const actx = () => ({
    ...ctx(),
    connect: async () => {
      connected = true;
      return c;
    },
  });

  beforeEach(async () => {
    connected = false;
    c = fakeClient({ evaluate: resolving(LIVE) });
    await saveState({ name: session, url: "https://x", title: "X", refs: REFS, updatedAt: Date.now() });
  });

  const rejects = async (p: Promise<string>, message: string) => {
    await expect(p).rejects.toThrow(message);
    expect(connected).toBe(false);
    expect(c.calls).toEqual([]);
  };

  test("check refuses a listitem and a textbox, sending nothing", async () => {
    await rejects(cmdCheck(actx(), "e1"), "ref 'e1' is not a checkbox or radio button (listitem)");
    await rejects(cmdCheck(actx(), "e8"), "ref 'e8' is not a checkbox or radio button (textbox)");
  });

  test("uncheck refuses a paragraph, sending nothing", async () => {
    await rejects(cmdUncheck(actx(), "e14"), "ref 'e14' is not a checkbox or radio button (paragraph)");
  });

  test("select refuses a non-<select> combobox and a listitem, sending nothing", async () => {
    await rejects(cmdSelect(actx(), "e12", "Paris"), "ref 'e12' is not a <select> element (combobox)");
    await rejects(cmdSelect(actx(), "e1", "x"), "ref 'e1' is not a <select> element (listitem)");
  });

  test("fill refuses a listitem, a <select> and a checkbox, sending nothing", async () => {
    const msg = (id: string, role: string) => `ref '${id}' is not an <input>, <textarea> or contenteditable element (${role})`;
    await rejects(cmdFill(actx(), "e1", "x"), msg("e1", "listitem"));
    await rejects(cmdFill(actx(), "e7", "x"), msg("e7", "combobox"));
    await rejects(cmdFill(actx(), "e2", "x"), msg("e2", "checkbox"));
    await rejects(cmdFill(actx(), "e14", "x"), msg("e14", "paragraph"));
  });

  test("check and uncheck accept checkbox, radio, switch, menuitemcheckbox, menuitemradio", async () => {
    for (const id of ["e2", "e3", "e4", "e5", "e6"]) {
      const sel = LIVE[id]!;
      await cmdCheck(actx(), id);
      await cmdUncheck(actx(), id);
      expect(c.calls).toContainEqual(["check", [sel]]);
      expect(c.calls).toContainEqual(["uncheck", [sel]]);
    }
  });

  test("select accepts a <select>", async () => {
    await cmdSelect(actx(), "e7", "red");
    expect(c.calls).toContainEqual(["select", ["select", "red"]]);
  });

  test("fill accepts textbox, textarea, searchbox, spinbutton, input combobox and contenteditable", async () => {
    await saveState({ name: session, url: "https://x", title: "X", refs: REFS, doc: "d1", updatedAt: Date.now() });
    for (const id of ["e8", "e9", "e10", "e11", "e12", "e13"]) {
      await cmdFill(actx(), id, "hi");
    }
    expect(c.calls.filter(([op]) => op === "type")).toHaveLength(6);
  });

  test("the CLI exits 1 on a wrong-kind ref", async () => {
    const home = await mkdtemp(join(tmpdir(), "bowser-kind-"));
    const prevHome = process.env.HOME;
    const inHome = async <T>(fn: () => Promise<T>): Promise<T> => {
      process.env.HOME = home;
      try {
        return await fn();
      } finally {
        process.env.HOME = prevHome;
      }
    };
    try {
      await inHome(() => saveState({ name: "kind", url: "https://x", title: "X", refs: REFS, updatedAt: Date.now() }));
      const p = Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "../src/cli.ts"), "-s", "kind", "check", "e1"],
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
      expect(stderr).toContain("ref 'e1' is not a checkbox or radio button (listitem)");
      expect(code).toBe(1);
    } finally {
      // Without the guard the CLI spawns a real daemon; do not leave it running.
      await killDaemons("kind");
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("ref commands resolve the ref in the live page first", () => {
  // The refs as 0.8.0 wrote them to state.json, each with the selector it was
  // saved with. Refs have no selector now; an old file still loads, and its
  // "saved-" selectors must reach no op. The page answers with "fresh-" ones.
  const REFS = [
    { id: "e1", selector: "saved-a", role: "link", name: "Home", tag: "a" },
    { id: "e2", selector: "saved-input", role: "textbox", name: "Email", tag: "input" },
    { id: "e3", selector: "saved-select", role: "combobox", name: "Color", tag: "select" },
    { id: "e4", selector: "saved-cb", role: "checkbox", name: "Agree", tag: "input" },
  ];
  // Each ref command, the ref it acts on, and the action op that must carry the fresh selector.
  // The fifth column: whether the resolve script also refuses a disabled
  // element (F20, and #270 for select). fill keeps its own disabled message;
  // hover does not refuse. The last: whether it refuses a covered one (#112,
  // #113); "label" when the element's own label on top does not count.
  const COMMANDS: Array<[string, string, string, (x: CommandContext) => Promise<string>, boolean, boolean | "label"]> = [
    ["click", "e1", "click", (x) => cmdClick(x, "e1"), true, true],
    ["fill", "e2", "click", (x) => cmdFill(x, "e2", "hi"), false, true],
    ["hover", "e1", "hover", (x) => cmdHover(x, "e1"), false, true],
    ["select", "e3", "select", (x) => cmdSelect(x, "e3", "red"), true, "label"],
    ["check", "e4", "check", (x) => cmdCheck(x, "e4"), true, "label"],
    ["uncheck", "e4", "uncheck", (x) => cmdUncheck(x, "e4"), true, "label"],
  ];

  beforeEach(async () => {
    await ensureSessionDir(session);
    await Bun.write(
      join(sessionDir(session), "state.json"),
      JSON.stringify({ name: session, url: "https://x", title: "X", refs: REFS, doc: "doc-1", updatedAt: Date.now() }),
    );
  });

  for (const [name, ref, op, run, enabled, hit] of COMMANDS) {
    const saved = REFS.find((r) => r.id === ref)!;
    const resolve = resolveRefScript(saved, { enabled, doc: "doc-1", ...(hit ? { hit } : {}) });
    if (hit) {
      for (const [by, said] of [
        [{ role: "generic", name: "", tag: "div" }, "generic <div>"],
        [{ role: "button", name: "+", tag: "button" }, 'button "+"'],
      ] as const) {
        test(`${name} on a ref covered by ${said} fails, exit 1, and sends no action (#112)`, async () => {
          const c = fakeClient({ resolve: (e) => (e === resolve ? { covered: by } : undefined) });
          const err = await run({ ...ctx(), connect: async () => c }).then(
            (out) => {
              throw new Error(`expected a failure, got ${out}`);
            },
            (e: Error) => e,
          );
          expect(err.message).toBe(
            `ref '${ref}' (${saved.role} "${saved.name}") is covered by ${said} at its click point; take a new snapshot or close what covers it`,
          );
          expect(reportFailure(err).code).toBe(1);
          expect(c.calls).toEqual([["resolve", [resolve]]]);
        });
      }
    }
    test(`${name} on a ref from another document fails, exit 1, and sends no action (#105)`, async () => {
      const c = fakeClient({ resolve: (e) => (e === resolve ? { gone: true } : undefined) });
      const err = await run({ ...ctx(), connect: async () => c }).then(
        (out) => {
          throw new Error(`expected a failure, got ${out}`);
        },
        (e: Error) => e,
      );
      expect(err.message).toBe(`ref '${ref}' is from a page that is no longer loaded; take a new snapshot`);
      expect(reportFailure(err).code).toBe(1);
      expect(c.calls).toEqual([["resolve", [resolve]]]);
    });

    test(`${name} on a ref whose element is gone fails with playwright-cli's message and sends no action`, async () => {
      const c = fakeClient({ evaluate: resolving({ [ref]: null }) });
      await expect(run({ ...ctx(), connect: async () => c })).rejects.toThrow(
        new Error(`ref '${ref}' not found in the current page snapshot. Try capturing new snapshot.`),
      );
      expect(c.calls).toEqual([["resolve", [resolve]]]);
    });

    test(`${name} on a ref whose element changed its role or name fails, exit 1, and sends no action`, async () => {
      const c = fakeClient({
        evaluate: (e) => (e === resolve ? { changed: { role: "button", name: "Delete account" } } : undefined),
      });
      const err = await run({ ...ctx(), connect: async () => c }).then(
        (out) => {
          throw new Error(`expected a failure, got ${out}`);
        },
        (e: Error) => e,
      );
      expect(err.message).toBe(`ref '${ref}' now points to button "Delete account", not ${saved.role} "${saved.name}"; take a new snapshot`);
      expect(reportFailure(err).code).toBe(1);
      expect(c.calls).toEqual([["resolve", [resolve]]]);
    });

    test(`${name} acts on the fresh selector the page returns, not the saved one`, async () => {
      const c = fakeClient({ evaluate: resolving({ [ref]: `fresh-${ref}` }) });
      await run({ ...ctx(), connect: async () => c });
      expect(c.calls[0]).toEqual(["resolve", [resolve]]);
      expect(c.calls.find(([o]) => o === op)?.[1][0]).toBe(`fresh-${ref}`);
      expect(JSON.stringify(c.calls)).not.toContain("saved-");
    });

    test(`${name} sends the snapshot's doc with its action (#111)`, async () => {
      const c = fakeClient({ evaluate: resolving({ [ref]: `fresh-${ref}` }) });
      await run({ ...ctx(), connect: async () => c });
      expect(c.calls.find(([o]) => o === op)?.[1]).toContain("doc-1");
    });

    test(`${name} whose action answers gone fails with the #105 message, exit 1 (#111)`, async () => {
      const c = fakeClient({ evaluate: resolving({ [ref]: `fresh-${ref}` }), [op]: () => ({ gone: true }) });
      const err = await run({ ...ctx(), connect: async () => c }).then(
        (out) => {
          throw new Error(`expected a failure, got ${out}`);
        },
        (e: Error) => e,
      );
      expect(err.message).toBe(`ref '${ref}' is from a page that is no longer loaded; take a new snapshot`);
      expect(reportFailure(err).code).toBe(1);
    });
  }

  test("fill clears the fresh selector, on the snapshot's document only (#111)", async () => {
    const c = fakeClient({ evaluate: resolving({ e2: "fresh-e2" }) });
    await cmdFill({ ...ctx(), connect: async () => c }, "e2", "hi");
    expect(c.calls).toContainEqual(["evaluate", [fillScript("fresh-e2", "hi", "doc-1")]]);
    expect(c.calls).toContainEqual(["type", ["hi", "doc-1"]]);
  });

  test("fill whose fill script answers gone fails with the #105 message and types nothing (#111)", async () => {
    const c = fakeClient({ evaluate: (e) => (resolvedId(e) === "e2" ? "fresh-e2" : { outcome: "gone" }) });
    await expect(cmdFill({ ...ctx(), connect: async () => c }, "e2", "hi")).rejects.toThrow(
      new Error("ref 'e2' is from a page that is no longer loaded; take a new snapshot"),
    );
    expect(c.calls.map(([o]) => o)).not.toContain("type");
  });

  test("fill whose type answers gone fails with the #105 message (#111)", async () => {
    const c = fakeClient({ evaluate: resolving({ e2: "fresh-e2" }), type: () => ({ gone: true }) });
    await expect(cmdFill({ ...ctx(), connect: async () => c }, "e2", "hi")).rejects.toThrow(
      new Error("ref 'e2' is from a page that is no longer loaded; take a new snapshot"),
    );
  });

  test("the resolve script embeds the ref, its role and its name with JSON.stringify", () => {
    const saved = { id: "e7", role: "button", name: 'Say "hi"' };
    for (const script of [resolveRefScript(saved), resolveRefScript(saved, { enabled: true })]) {
      expect(script).toContain(JSON.stringify("e7"));
      expect(script).toContain(JSON.stringify("button"));
      expect(script).toContain(JSON.stringify('Say "hi"'));
    }
  });

  test("the enabled check is a different script, so the fakes above tell them apart", () => {
    const saved = { id: "e7", role: "button", name: "Go" };
    expect(resolveRefScript(saved, { enabled: true })).not.toBe(resolveRefScript(saved));
  });
});

describe("screenshot", () => {
  const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  // #69: WebKit refuses to capture a viewport whose pixel buffer reaches
  // 4 GiB, and says only "An unknown error occurred". 16384x16384 at pixel
  // ratio 2 is 32768x32768 pixels; the tallest capture at that width is
  // 16383 (measured, Bun 1.4.2).
  const failingCapture = () => {
    throw new Error("An unknown error occurred");
  };
  const viewport = (w: number, h: number, dpr: number) => (expr: string) => (expr === READ_VIEWPORT ? [w, h, dpr] : undefined);

  test("a viewport too large to capture is a UserError naming the size that fits (#69)", async () => {
    const c = fakeClient({ screenshot: failingCapture, evaluate: viewport(16384, 16384, 2) });
    const err = await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: join(tmp, "big.png") }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe(
      "screenshot: WebKit cannot capture a 16384x16384 viewport at pixel ratio 2 (its pixels would fill 4 GiB); " +
        "run 'bowser resize 16384 16383' or smaller",
    );
    expect(reportFailure(err).code).toBe(1);
  });

  test("a failed capture of a viewport that fits keeps its own error (#69)", async () => {
    const c = fakeClient({ screenshot: failingCapture, evaluate: viewport(800, 600, 2) });
    const err = await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: join(tmp, "small.png") }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(UserError);
    expect((err as Error).message).toBe("An unknown error occurred");
  });

  test("a capture that works does not read the viewport (#69)", async () => {
    const c = fakeClient({ screenshot: () => PNG_B64 });
    await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: join(tmp, "ok.png") });
    expect(c.calls.map(([op]) => op)).not.toContain("evaluate");
  });

  test("--filename decodes the base64 and writes a real PNG at the given path", async () => {
    const tmpFile = join(tmp, `shot-${Date.now()}.png`);
    const c = fakeClient({ screenshot: () => PNG_B64 });
    const out = await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: tmpFile });
    expect(out).toBe(`wrote ${tmpFile} (1×1)`);
    const written = new Uint8Array(await Bun.file(tmpFile).arrayBuffer());
    expect([...written.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  test("a --filename with another extension, or none, is a usage error before any request (#197)", async () => {
    for (const name of ["shot.webp", "shot", ".jpg"]) {
      const c = fakeClient({ screenshot: () => PNG_B64 });
      const err = await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: join(tmp, name) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toBe(`screenshot: --filename must end in .png, .jpg or .jpeg, got '${join(tmp, name)}'`);
      expect(reportFailure(err).code).toBe(1);
      expect(c.calls).toEqual([]);
    }
  });

  test("--filename=x.jpg reports the size of the JPEG written (#197)", async () => {
    const file = join(tmp, "shot.jpg");
    const jpeg = await new Bun.Image(Buffer.from(PNG_B64, "base64")).resize(5, 3, { fit: "fill" }).jpeg().bytes();
    const c = fakeClient({ screenshot: () => Buffer.from(jpeg).toString("base64") });
    expect(await cmdScreenshot({ ...ctx(), connect: async () => c }, { filename: file })).toBe(`wrote ${file} (5×3)`);
  });

  test("no --filename writes a default screenshot-<session>.png in the cwd", async () => {
    const origCwd = process.cwd();
    process.chdir(tmp);
    try {
      const session = "shotdefault";
      const c = fakeClient({ screenshot: () => PNG_B64 });
      const out = await cmdScreenshot({ session, json: false, connect: async () => c }, {});
      // The absolute path it wrote (F37): a relative one says nothing to a
      // caller that does not know this process's cwd.
      expect(out).toBe(`wrote ${join(realpathSync(tmp), "screenshot-shotdefault.png")} (1×1)`);
      expect(await Bun.file(join(tmp, "screenshot-shotdefault.png")).exists()).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });

  test("--json reports the absolute path, for a relative --filename too (F37)", async () => {
    const origCwd = process.cwd();
    process.chdir(tmp);
    try {
      const c = fakeClient({ screenshot: () => PNG_B64 });
      const out = await cmdScreenshot({ ...ctx({ json: true }), connect: async () => c }, { filename: "rel-shot.png" });
      expect(JSON.parse(out)).toEqual({
        ok: true,
        filename: join(realpathSync(tmp), "rel-shot.png"),
        width: 1,
        height: 1,
      });
    } finally {
      process.chdir(origCwd);
    }
  });

  test("no --filename auto-increments when the default file already exists", async () => {
    const origCwd = process.cwd();
    process.chdir(tmp);
    try {
      const session = "shotinc";
      await Bun.write(join(tmp, "screenshot-shotinc.png"), "existing");
      const c = fakeClient({ screenshot: () => PNG_B64 });
      const out = await cmdScreenshot({ session, json: false, connect: async () => c }, {});
      expect(out).toBe(`wrote ${join(realpathSync(tmp), "screenshot-shotinc-1.png")} (1×1)`);
      expect(await Bun.file(join(tmp, "screenshot-shotinc-1.png")).exists()).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });

  test("sends an ABSOLUTE path so the daemon (different cwd) writes to the right place", async () => {
    const origCwd = process.cwd();
    process.chdir(tmp);
    try {
      const c = fakeClient({ screenshot: () => PNG_B64 });
      await cmdScreenshot({ session: "shotabs", json: false, connect: async () => c }, { filename: "rel.png" });
      const call = c.calls.find(([op]) => op === "screenshot")!;
      expect(isAbsolute(call[1][0] as string)).toBe(true);
      // Use process.cwd() after chdir — on macOS mkdtemp returns /var/... but
      // cwd() resolves symlinks to /private/var/..., so we must compare against
      // the resolved form rather than the raw tmp string.
      expect(call[1][0]).toBe(join(process.cwd(), "rel.png"));
    } finally {
      process.chdir(origCwd);
    }
  });
});

describe("screenshot --scale", () => {
  const ONE_PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const pngB64 = async (w: number, h: number) => Buffer.from(await new Bun.Image(ONE_PX).resize(w, h, { fit: "fill" }).png().bytes()).toString("base64");
  const shoot = (c: ReturnType<typeof fakeClient>, scale: string | undefined, json = false, file = join(tmp, "scaled.png")) =>
    cmdScreenshot({ ...ctx({ json }), connect: async () => c }, { filename: file, scale });

  test("a scale that is not a number above 0 is a usage error", async () => {
    for (const raw of ["0", "-1", "abc", "0x2", " ", "", "9".repeat(400)]) {
      const c = fakeClient({ screenshot: () => pngB64(1, 1) });
      const err = await shoot(c, raw).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toBe(`screenshot: --scale must be a number above 0, got '${raw}'`);
      expect(reportFailure(err).code).toBe(1);
      expect(c.calls).toEqual([]);
    }
  });

  test("--scale= reaches the command as an empty value", async () => {
    const err = await run(["screenshot", "--scale=", "-s", session], { connect: async () => fakeClient({}) }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("screenshot: --scale must be a number above 0, got ''");
    expect(reportFailure(err).code).toBe(1);
  });

  test("the scale goes to the daemon", async () => {
    const c = fakeClient({ screenshot: () => pngB64(1, 1) });
    await shoot(c, "1.5");
    expect(c.calls.find(([op]) => op === "screenshot")![1]).toEqual([join(tmp, "scaled.png"), 1.5]);
  });

  test("a scale the display cannot give is refused", async () => {
    const c = fakeClient({ screenshot: () => ({ dpr: 1 }) });
    const file = join(tmp, "refused.png");
    const err = await shoot(c, "2", false, file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe("screenshot: --scale=2 needs a display at pixel ratio 2 or more; this one is 1");
    expect(reportFailure(err).code).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  test("a viewport too large to capture keeps its advice under --scale", async () => {
    const c = fakeClient({
      screenshot: () => {
        throw new Error("An unknown error occurred");
      },
      evaluate: (expr: string) => (expr === READ_VIEWPORT ? [16384, 16384, 2] : undefined),
    });
    const err = await shoot(c, "1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe(
      "screenshot: WebKit cannot capture a 16384x16384 viewport at pixel ratio 2 (its pixels would fill 4 GiB); " +
        "run 'bowser resize 16384 16383' or smaller",
    );
  });

  test("the reply names the file's size", async () => {
    const file = join(tmp, "scaled.png");
    for (const scale of [undefined, "1"]) {
      expect(await shoot(fakeClient({ screenshot: () => pngB64(3, 2) }), scale)).toBe(`wrote ${file} (3×2)`);
      expect(JSON.parse(await shoot(fakeClient({ screenshot: () => pngB64(3, 2) }), scale, true))).toEqual({
        ok: true,
        filename: file,
        width: 3,
        height: 2,
      });
    }
  });
});

describe("screenshot fonts", () => {
  const shoot = (c: ReturnType<typeof fakeClient>, json = false) =>
    cmdScreenshot({ ...ctx({ json }), connect: async () => c }, { filename: join(tmp, "fonts.png") });
  const abs = () => join(tmp, "fonts.png");

  test("a screenshot taken while fonts load says so", async () => {
    const loading = () => fakeClient({ screenshot: (path) => ({ path: path, fontsLoading: true }) });
    expect(await shoot(loading())).toBe(`wrote ${abs()} (1×1); fonts still loading`);
    expect(JSON.parse(await shoot(loading(), true))).toEqual({
      ok: true,
      filename: abs(),
      width: 1,
      height: 1,
      fontsLoading: true,
    });
  });

  test("a screenshot after fonts loaded has no note", async () => {
    expect(await shoot(fakeClient())).toBe(`wrote ${abs()} (1×1)`);
    expect(JSON.parse(await shoot(fakeClient(), true))).toEqual({ ok: true, filename: abs(), width: 1, height: 1 });
  });
});

describe("console (#381)", () => {
  const messages = [
    { type: "log", text: "one" },
    { type: "trace", text: "two" },
    { type: "debug", text: "detail" },
    { type: "warning", text: "three" },
    { type: "error", text: "four" },
  ];
  const connect = (dropped?: true) => async () => fakeClient({ console: () => ({ messages, ...(dropped && { dropped }) }) });

  test.each([
    ["error", ["[ERROR] four"]],
    ["warning", ["[WARNING] three", "[ERROR] four"]],
    [undefined, ["[LOG] one", "[WARNING] three", "[ERROR] four"]],
  ])("min-level %p prints that level and the more severe", async (level, lines) => {
    expect((await cmdConsole({ ...ctx(), connect: connect() }, level)).split("\n")).toEqual([
      "Total messages: 5 (Errors: 1, Warnings: 1)",
      `Returning ${lines.length} messages for level "${level ?? "info"}"`,
      "",
      ...lines,
    ]);
  });

  test("debug prints them all, and says when older ones were dropped", async () => {
    expect(await cmdConsole({ ...ctx(), connect: connect(true) }, "debug")).toBe(
      "Total messages: 5 (Errors: 1, Warnings: 1)\nSome messages were dropped\n\n[LOG] one\n[TRACE] two\n[DEBUG] detail\n[WARNING] three\n[ERROR] four",
    );
  });

  test("--json gives the counts and the messages of the level", async () => {
    expect(JSON.parse(await cmdConsole({ ...ctx(), json: true, connect: connect(true) }, "error"))).toEqual({
      total: 5,
      errors: 1,
      warnings: 1,
      messages: [{ type: "error", text: "four" }],
      dropped: true,
    });
  });

  test("no messages: the counts alone, with no blank line after them", async () => {
    const none = async () => fakeClient({ console: () => ({ messages: [] }) });
    expect(await cmdConsole({ ...ctx(), connect: none })).toBe("Total messages: 0 (Errors: 0, Warnings: 0)");
  });

  test("an unknown level is refused before the daemon is asked", async () => {
    const c = fakeClient();
    await expect(cmdConsole({ ...ctx(), connect: async () => c }, "warn")).rejects.toThrow(
      "usage: bowser console [min-level]: error, warning, info, debug (got 'warn')",
    );
    expect(c.calls).toEqual([]);
  });
});

describe("resize", () => {
  test("sends the resize op with numeric width/height and reports them", async () => {
    const c = fakeClient({});
    const out = await cmdResize({ ...ctx(), connect: async () => c }, "800", "600");
    expect(out).toBe("resized 800x600");
    const call = c.calls.find(([op]) => op === "resize")!;
    expect(call[1]).toEqual([800, 600]);
  });

  test("--json reports ok with numeric dimensions", async () => {
    const c = fakeClient({});
    const out = await cmdResize({ ...ctx({ json: true }), connect: async () => c }, "1024", "768");
    expect(JSON.parse(out)).toEqual({ ok: true, width: 1024, height: 768 });
  });

  test.each([
    ["", "600"],
    ["800", ""],
    ["800", "0"],
    ["-1", "600"],
    ["800", "12.5"],
    ["wide", "600"],
    ["16385", "100"],
    ["100", "100000"],
  ])("rejects invalid dimensions (%p, %p) before any daemon request", async (w, h) => {
    const c = fakeClient({});
    await expect(cmdResize({ ...ctx(), connect: async () => c }, w, h)).rejects.toThrow("usage: bowser resize <width> <height> (each 1 to 16384)");
    expect(c.calls).toEqual([]);
  });

  test("accepts WebKit's largest side, 16384 (F22)", async () => {
    const c = fakeClient({});
    expect(await cmdResize({ ...ctx(), connect: async () => c }, "16384", "16384")).toBe("resized 16384x16384");
  });
});

describe("localstorage", () => {
  test("list returns empty string when no entries", async () => {
    const c = fakeClient({ evaluate: () => ({}) });
    const out = await cmdLocalStorageList({ ...ctx(), connect: async () => c });
    expect(out).toBe("");
  });

  test("list renders k=v lines", async () => {
    const c = fakeClient({ evaluate: () => ({ token: "abc", theme: "dark" }) });
    const out = await cmdLocalStorageList({ ...ctx(), connect: async () => c });
    expect(out.split("\n").sort()).toEqual(["theme=dark", "token=abc"]);
  });

  test("list --json returns object", async () => {
    const c = fakeClient({ evaluate: () => ({ token: "abc" }) });
    const out = await cmdLocalStorageList({ ...ctx({ json: true }), connect: async () => c });
    expect(JSON.parse(out)).toEqual({ token: "abc" });
  });

  test("get returns raw value", async () => {
    const c = fakeClient({ evaluate: () => "abc" });
    const out = await cmdLocalStorageGet({ ...ctx(), connect: async () => c }, "token");
    expect(out).toBe("abc");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`localStorage.getItem("token")`);
  });

  test("get missing key returns empty string", async () => {
    const c = fakeClient({ evaluate: () => null });
    const out = await cmdLocalStorageGet({ ...ctx(), connect: async () => c }, "token");
    expect(out).toBe("");
  });

  test("get --json includes null for missing key", async () => {
    const c = fakeClient({ evaluate: () => null });
    const out = await cmdLocalStorageGet({ ...ctx({ json: true }), connect: async () => c }, "missing");
    expect(JSON.parse(out)).toEqual({ ok: true, key: "missing", value: null });
  });

  test("get rejects empty key", async () => {
    await expect(cmdLocalStorageGet(ctx(), "")).rejects.toThrow(/usage:/);
  });

  test("set sends setItem evaluate with JSON-escaped key/value", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdLocalStorageSet({ ...ctx(), connect: async () => c }, "tok", `va"l`);
    expect(out).toBe("set tok");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`localStorage.setItem("tok", "va\\"l")`);
  });

  test("set rejects missing args", async () => {
    await expect(cmdLocalStorageSet(ctx(), "", "v")).rejects.toThrow(/usage:/);
  });

  test("delete sends removeItem evaluate", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdLocalStorageDelete({ ...ctx(), connect: async () => c }, "tok");
    expect(out).toBe("deleted tok");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`localStorage.removeItem("tok")`);
  });

  test("clear sends clear evaluate", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdLocalStorageClear({ ...ctx(), connect: async () => c });
    expect(out).toBe("cleared");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`localStorage.clear()`);
  });

  test("clear --json", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdLocalStorageClear({ ...ctx({ json: true }), connect: async () => c });
    expect(JSON.parse(out)).toEqual({ ok: true });
  });
});

describe("sessionstorage", () => {
  test("list returns empty string when no entries", async () => {
    const c = fakeClient({ evaluate: () => ({}) });
    const out = await cmdSessionStorageList({ ...ctx(), connect: async () => c });
    expect(out).toBe("");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain("sessionStorage.length");
  });

  test("get returns raw value", async () => {
    const c = fakeClient({ evaluate: () => "abc" });
    const out = await cmdSessionStorageGet({ ...ctx(), connect: async () => c }, "token");
    expect(out).toBe("abc");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`sessionStorage.getItem("token")`);
  });

  test("set sends setItem evaluate with JSON-escaped key/value", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdSessionStorageSet({ ...ctx(), connect: async () => c }, "tok", `va"l`);
    expect(out).toBe("set tok");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`sessionStorage.setItem("tok", "va\\"l")`);
  });

  test("delete sends removeItem evaluate", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdSessionStorageDelete({ ...ctx(), connect: async () => c }, "tok");
    expect(out).toBe("deleted tok");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`sessionStorage.removeItem("tok")`);
  });

  test("clear sends clear evaluate", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdSessionStorageClear({ ...ctx(), connect: async () => c });
    expect(out).toBe("cleared");
    const expr = c.calls[0]![1][0] as string;
    expect(expr).toContain(`sessionStorage.clear()`);
  });
});

describe("history (go-back/go-forward/reload)", () => {
  test("go-back", async () => {
    const c = fakeClient({});
    await cmdHistory({ ...ctx(), connect: async () => c }, "back");
    expect(c.calls).toContainEqual(["back", []]);
  });
  test("go-forward", async () => {
    const c = fakeClient({});
    await cmdHistory({ ...ctx(), connect: async () => c }, "forward");
    expect(c.calls).toContainEqual(["forward", []]);
  });
  test("reload", async () => {
    const c = fakeClient({});
    await cmdHistory({ ...ctx(), connect: async () => c }, "reload");
    expect(c.calls).toContainEqual(["reload", []]);
  });
});

describe("eval", () => {
  test("string result is printed as-is", async () => {
    const c = fakeClient({ evaluate: () => "hello" });
    const out = await cmdEval({ ...ctx(), connect: async () => c }, "document.title");
    expect(out).toBe("hello");
    expect(c.calls[0]).toEqual(["evaluate", ["document.title"]]);
  });

  test("object result is JSON.stringified", async () => {
    const c = fakeClient({ evaluate: () => ({ a: 1 }) });
    const out = await cmdEval({ ...ctx(), connect: async () => c }, "window.obj");
    expect(out).toBe('{"a":1}');
  });

  test("undefined result prints empty string", async () => {
    const c = fakeClient({ evaluate: () => undefined });
    const out = await cmdEval({ ...ctx(), connect: async () => c }, "void 0");
    expect(out).toBe("");
  });

  test("null result prints empty string", async () => {
    const c = fakeClient({ evaluate: () => null });
    const out = await cmdEval({ ...ctx(), connect: async () => c }, "null");
    expect(out).toBe("");
  });

  test("--json wraps result in { ok, result }", async () => {
    const c = fakeClient({ evaluate: () => 42 });
    const out = await cmdEval({ ...ctx({ json: true }), connect: async () => c }, "1+1");
    expect(JSON.parse(out)).toEqual({ ok: true, result: 42 });
  });

  test("empty expression throws usage error", async () => {
    await expect(cmdEval(ctx(), "")).rejects.toThrow(/^usage: bowser eval/);
  });
});

describe("run-code", () => {
  test("sends the code in runCodeScript and prints the page's value", async () => {
    const c = fakeClient({ evaluate: () => ({ value: 2 }) });
    const out = await cmdRunCode({ ...ctx(), connect: async () => c }, "return 1+1");
    expect(out).toBe("2");
    expect(c.calls[0]![1][0]).toBe(runCodeScript("return 1+1"));
  });

  test("a function result exits 1 with the no-Playwright-page message (spec F18)", async () => {
    const c = fakeClient({ evaluate: () => ({ fn: true }) });
    const err = await cmdRunCode({ ...ctx(), connect: async () => c }, "async page => 1").then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe("run-code runs JavaScript in the page and has no Playwright 'page'; write statements and use return");
    expect(reportFailure(err).code).toBe(1);
  });

  test("undefined result prints empty string", async () => {
    const c = fakeClient({ evaluate: () => ({}) });
    const out = await cmdRunCode({ ...ctx(), connect: async () => c }, "1+1");
    expect(out).toBe("");
  });

  test("--json wraps result in { ok, result }", async () => {
    const c = fakeClient({ evaluate: () => ({ value: "x" }) });
    const out = await cmdRunCode({ ...ctx({ json: true }), connect: async () => c }, "return 'x'");
    expect(JSON.parse(out)).toEqual({ ok: true, result: "x" });
  });

  test("empty code throws usage error", async () => {
    await expect(cmdRunCode(ctx(), "")).rejects.toThrow(/^usage: bowser run-code/);
  });
});

describe("context helpers", () => {
  test("reply picks JSON or text by ctx.json, with identical JSON.stringify output", () => {
    expect(reply({ session: "s", json: true }, { ok: true, ref: "e1" }, "clicked e1")).toBe(JSON.stringify({ ok: true, ref: "e1" }));
    expect(reply({ session: "s", json: false }, { ok: true, ref: "e1" }, "clicked e1")).toBe("clicked e1");
  });

  test("syncState keeps refs and name, replaces url and title, bumps updatedAt", async () => {
    const refs = [{ id: "e1", role: "link", name: "x", tag: "a" }];
    await saveState({ name: "sync", url: "https://old/", title: "Old", refs, updatedAt: 1 });
    const prev = (await loadState("sync"))!;
    await syncState(prev, { url: "https://new/", title: "New" });
    const next = (await loadState("sync"))!;
    expect(next.name).toBe("sync");
    expect(next.url).toBe("https://new/");
    expect(next.title).toBe("New");
    expect(next.refs).toEqual(prev.refs);
    expect(next.updatedAt).toBeGreaterThan(1);
  });
});

describe("fill --stdin", () => {
  const REFS = [{ id: "e2", role: "textbox", name: "Password", tag: "input" }];
  const SECRET = "hunter2-S3cr3t!";

  let connected: boolean;
  let c: ReturnType<typeof fakeClient>;
  let reads: number;
  /** A context whose stdin holds `input` and whose connect is recorded. */
  const sctx = (input: string, overrides: Partial<CommandContext> = {}): CommandContext => ({
    ...ctx(),
    connect: async () => {
      connected = true;
      return c;
    },
    readStdin: async () => {
      reads++;
      return input;
    },
    ...overrides,
  });
  const typed = () => c.calls.filter(([op]) => op === "type").map(([, a]) => a[0]);

  beforeEach(async () => {
    connected = false;
    reads = 0;
    c = fakeClient({ evaluate: resolving({ e2: "input" }) });
    await saveState({ name: session, url: "https://x", title: "X", refs: REFS, doc: "d1", updatedAt: Date.now() });
  });

  const CASES: Array<[string, string, string]> = [
    ["one trailing \\n is removed", `${SECRET}\n`, SECRET],
    ["one trailing \\r\\n is removed", `${SECRET}\r\n`, SECRET],
    ["input without a line ending is kept whole", SECRET, SECRET],
    ["only the last of two line endings is removed", `${SECRET}\n\n`, `${SECRET}\n`],
    ["only the last of two \\r\\n endings is removed", `${SECRET}\r\n\r\n`, `${SECRET}\r\n`],
    ["trailing spaces and tabs before the newline are kept", `${SECRET} \t\n`, `${SECRET} \t`],
    ["leading whitespace is kept", `  ${SECRET}\n`, `  ${SECRET}`],
    ["multi-line input keeps its inner newlines", "line one\nline two\n", "line one\nline two"],
    ["quotes are kept verbatim", `he said "hi" and 'bye'\n`, `he said "hi" and 'bye'`],
    ["dollar signs and backticks are kept verbatim", "$HOME $(id) `id` ${x}\n", "$HOME $(id) `id` ${x}"],
    ["backslashes are kept verbatim", "a\\b\\n\\\\\n", "a\\b\\n\\\\"],
    ["empty input fills the empty string", "", ""],
    ["a lone newline fills the empty string", "\n", ""],
  ];
  for (const [name, input, expected] of CASES) {
    test(`types stdin as given: ${name}`, async () => {
      await cmdFill(sctx(input), "e2", undefined, { stdin: true });
      expect(typed()).toEqual([expected]);
    });
  }

  test("the plain answer names the ref and does not echo the text", async () => {
    const out = await cmdFill(sctx(`${SECRET}\n`), "e2", undefined, { stdin: true });
    expect(out).toBe(`filled e2 (textbox "Password")`);
    expect(out).not.toContain(SECRET);
  });

  test("the --json answer has no text key and does not echo the text", async () => {
    const out = await cmdFill(sctx(`${SECRET}\n`, { json: true }), "e2", undefined, { stdin: true });
    expect(JSON.parse(out)).toEqual({ ok: true, ref: "e2", element: { role: "textbox", name: "Password" } });
    expect(out).not.toContain(SECRET);
  });

  test("fill <ref> <text> answers --json without the text", async () => {
    const out = await cmdFill(sctx("", { json: true }), "e2", SECRET);
    expect(JSON.parse(out)).toEqual({ ok: true, ref: "e2", element: { role: "textbox", name: "Password" } });
    expect(out).not.toContain(SECRET);
    expect(reads).toBe(0);
  });

  test("fill <ref> <text> answers in plain text without the text", async () => {
    const out = await cmdFill(sctx(""), "e2", SECRET);
    expect(out).toBe(`filled e2 (textbox "Password")`);
    expect(out).not.toContain(SECRET);
  });

  test("fill <ref> <text>: a missing, wrong-kind or stale ref error does not contain the text", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [...REFS, { id: "e1", role: "listitem", name: "", tag: "li" }],
      updatedAt: Date.now(),
    });
    // e2 is stale: the page no longer has it, so liveSelector refuses.
    c = fakeClient({ evaluate: resolving({ e2: null }) });
    for (const ref of ["e1", "e9", "e2"]) {
      const err = await cmdFill(sctx(""), ref, SECRET).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(SECRET);
    }
    expect(typed()).toEqual([]);
  });

  test("--stdin with a <text> positional is a usage error before stdin or the daemon", async () => {
    await expect(cmdFill(sctx(SECRET), "e2", "x", { stdin: true })).rejects.toThrow(/^usage: .*--stdin/);
    expect(reads).toBe(0);
    expect(connected).toBe(false);
  });

  test("neither <text> nor --stdin is a usage error naming both forms", async () => {
    await expect(cmdFill(sctx(SECRET), "e2", undefined)).rejects.toThrow(/^usage: bowser fill <ref> <text>.*--stdin/);
    expect(reads).toBe(0);
    expect(connected).toBe(false);
  });

  test("stdin is read before any daemon request", async () => {
    const order: string[] = [];
    await cmdFill(
      sctx("", {
        readStdin: async () => {
          order.push("stdin");
          return SECRET;
        },
        connect: async () => {
          order.push("connect");
          return c;
        },
      }),
      "e2",
      undefined,
      { stdin: true },
    );
    expect(order).toEqual(["stdin", "connect"]);
  });

  test("an error after reading stdin does not contain the text", async () => {
    // Wrong-kind and missing refs are the errors that follow the read.
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      refs: [{ id: "e1", role: "listitem", name: "", tag: "li" }],
      updatedAt: Date.now(),
    });
    for (const ref of ["e1", "e9"]) {
      const err = await cmdFill(sctx(SECRET), ref, undefined, { stdin: true }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(SECRET);
    }
    expect(connected).toBe(false);
  });

  test("the registry's fill reads stdin under --stdin", async () => {
    await findCommand("fill")!.run(sctx(`${SECRET}\n`), { positional: ["e2"], flags: { stdin: true } });
    expect(typed()).toEqual([SECRET]);
  });

  test("the registry's fill refuses --stdin with a <text> positional", async () => {
    await expect(findCommand("fill")!.run(sctx(SECRET), { positional: ["e2", "x"], flags: { stdin: true } })).rejects.toThrow(/^usage:/);
    expect(connected).toBe(false);
  });

  test("the registry's fill without <text> or --stdin is a usage error, not an empty fill", async () => {
    await expect(findCommand("fill")!.run(sctx(SECRET), { positional: ["e2"], flags: {} })).rejects.toThrow(/^usage:/);
    expect(connected).toBe(false);
  });

  test('the registry\'s fill <ref> "" still fills the empty string', async () => {
    await findCommand("fill")!.run(sctx(SECRET), { positional: ["e2", ""], flags: {} });
    expect(typed()).toEqual([""]);
    expect(reads).toBe(0);
  });

  test("the default reader refuses a terminal with a usage error and does not read", async () => {
    let read = false;
    await expect(
      readStdin({ isTTY: true }, async () => {
        read = true;
        return SECRET;
      }),
    ).rejects.toThrow(/^usage: .*--stdin/);
    expect(read).toBe(false);
  });

  test("the default reader reads a pipe", async () => {
    expect(await readStdin({ isTTY: false }, async () => SECRET)).toBe(SECRET);
    expect(await readStdin({}, async () => SECRET)).toBe(SECRET);
  });

  test("the CLI exits 1 on --stdin plus <text>, without a daemon or echoing stdin", async () => {
    const home = await mkdtemp(join(tmpdir(), "bowser-stdin-"));
    const prevHome = process.env.HOME;
    const inHome = async <T>(fn: () => Promise<T>): Promise<T> => {
      process.env.HOME = home;
      try {
        return await fn();
      } finally {
        process.env.HOME = prevHome;
      }
    };
    try {
      await inHome(() => saveState({ name: "stdin", url: "https://x", title: "X", refs: REFS, doc: "d1", updatedAt: Date.now() }));
      const p = Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "../src/cli.ts"), "-s", "stdin", "fill", "e2", "x", "--stdin"],
        env: { ...process.env, HOME: home, FORCE_COLOR: "0" },
        stdin: new TextEncoder().encode(`${SECRET}\n`),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect(stderr).toStartWith("bowser: usage:");
      expect(stdout + stderr).not.toContain(SECRET);
      expect(code).toBe(1);
      expect(existsSync(await inHome(async () => pidPath("stdin")))).toBe(false);
    } finally {
      await killDaemons("stdin");
      await rm(home, { recursive: true, force: true });
    }
  });
});
describe("dialogs", () => {
  const dismissed = {
    type: "confirm" as const,
    message: "sure?",
    state: "dismissed" as const,
    unanswered: true as const,
  };
  const DISMISSED_OUT = '### Modal state\n- ["confirm" dialog with message "sure?"]: dismissed (run dialog-accept before the action to accept it)';

  async function clickable() {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      updatedAt: Date.now(),
      doc: "d1",
      refs: [
        { id: "e1", role: "button", name: "go", tag: "button" },
        { id: "e2", role: "textbox", name: "Email", tag: "input" },
      ],
    });
  }

  test("a click during which a dialog was answered prints its answer and then the modal state", async () => {
    await clickable();
    const c = fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: [dismissed] });
    const out = await cmdClick({ ...ctx(), connect: async () => c }, "e1");
    expect(out).toBe(`clicked e1 (button "go")\n${DISMISSED_OUT}`);
  });

  test("--json: the command's object gains a dialogs array, without the internal hint flag", async () => {
    await clickable();
    const c = fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: [dismissed] });
    const out = JSON.parse(await cmdClick({ ...ctx({ json: true }), connect: async () => c }, "e1"));
    expect(out.dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed" }]);
  });

  test("past 20 dialogs, the report and --json list the first 20 and count the rest (ET-14)", async () => {
    await clickable();
    const many = Array.from({ length: 23 }, (_, i) => ({
      type: "alert" as const,
      message: `tick ${i}`,
      state: "dismissed" as const,
      unanswered: true as const,
    }));
    const out = await cmdClick({ ...ctx(), connect: async () => fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: many }) }, "e1");
    const lines = out.split("\n");
    expect(lines).toHaveLength(23);
    expect(lines[21]).toBe(`- ["alert" dialog with message "tick 19"]: dismissed`);
    expect(lines[22]).toBe("- and 3 more dialogs");
    const json = JSON.parse(
      await cmdClick({ ...ctx({ json: true }), connect: async () => fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: many }) }, "e1"),
    );
    expect(json.dialogs).toHaveLength(20);
    expect(json.dialogs[19]).toEqual({ type: "alert", message: "tick 19", state: "dismissed" });
    expect(json.dialogsOmitted).toBe(3);
  });

  test("exactly 20 dialogs are all listed, with no count", async () => {
    await clickable();
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      type: "alert" as const,
      message: `tick ${i}`,
      state: "dismissed" as const,
      unanswered: true as const,
    }));
    const out = await cmdClick({ ...ctx(), connect: async () => fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: twenty }) }, "e1");
    expect(out.split("\n")).toHaveLength(22);
    expect(out).not.toContain("more dialogs");
    const json = JSON.parse(
      await cmdClick({ ...ctx({ json: true }), connect: async () => fakeClient({ evaluate: resolving({ e1: "button" }) }, { dialogs: twenty }) }, "e1"),
    );
    expect("dialogsOmitted" in json).toBe(false);
  });

  test("no dialog, no modal state and no dialogs key", async () => {
    await clickable();
    const c = fakeClient({ evaluate: resolving({ e1: "button" }) });
    expect(await cmdClick({ ...ctx(), connect: async () => c }, "e1")).toBe('clicked e1 (button "go")');
    const json = JSON.parse(await cmdClick({ ...ctx({ json: true }), connect: async () => c }, "e1"));
    expect("dialogs" in json).toBe(false);
  });

  test("answered dialogs print their answer; only a dismissal for lack of an answer carries the hint, and never an alert's", async () => {
    const c = fakeClient(
      { evaluate: () => "done" },
      {
        dialogs: [
          { type: "confirm", message: "sure?", state: "accepted" },
          { type: "prompt", message: "name?", defaultValue: "def", state: "dismissed", unanswered: true },
          { type: "alert", message: "hi", state: "dismissed", unanswered: true },
        ],
      },
    );
    const out = await cmdEval({ ...ctx(), connect: async () => c }, "go()");
    expect(out).toBe(
      [
        "done",
        "### Modal state",
        '- ["confirm" dialog with message "sure?"]: accepted',
        '- ["prompt" dialog with message "name?"]: dismissed (run dialog-accept before the action to accept it)',
        '- ["alert" dialog with message "hi"]: dismissed',
      ].join("\n"),
    );
  });

  test("--json dialogs carry type, message, defaultValue, state and answer, and nothing else", async () => {
    const c = fakeClient(
      { evaluate: () => 1 },
      {
        dialogs: [
          { type: "prompt", message: "name?", defaultValue: "def", state: "accepted", answer: "typed" },
          { type: "prompt", message: "again?", defaultValue: "", state: "dismissed", unanswered: true },
        ],
      },
    );
    const out = JSON.parse(await cmdEval({ ...ctx({ json: true }), connect: async () => c }, "go()"));
    expect(out).toEqual({
      ok: true,
      result: 1,
      dialogs: [
        { type: "prompt", message: "name?", defaultValue: "def", state: "accepted", answer: "typed" },
        { type: "prompt", message: "again?", defaultValue: "", state: "dismissed" },
      ],
    });
  });

  test("goto, fill, press, hover, select, check, uncheck, type, run-code, go-back and open report dialogs too", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      updatedAt: Date.now(),
      doc: "d1",
      refs: [
        { id: "e2", role: "textbox", name: "Email", tag: "input" },
        { id: "e3", role: "combobox", name: "Color", tag: "select" },
        { id: "e4", role: "checkbox", name: "Agree", tag: "input" },
      ],
    });
    const c = () => fakeClient({ evaluate: resolving({ e2: "input", e3: "select", e4: "input.cb" }) }, { dialogs: [dismissed] });
    const outs = [
      await cmdGoto({ ...ctx(), connect: async () => c() }, "https://x/"),
      await cmdFill({ ...ctx(), connect: async () => c() }, "e2", "x"),
      await cmdPress({ ...ctx(), connect: async () => c() }, "Enter"),
      await cmdHover({ ...ctx(), connect: async () => c() }, "e4"),
      await cmdSelect({ ...ctx(), connect: async () => c() }, "e3", "blue"),
      await cmdCheck({ ...ctx(), connect: async () => c() }, "e4"),
      await cmdUncheck({ ...ctx(), connect: async () => c() }, "e4"),
      await cmdType({ ...ctx(), connect: async () => c() }, "hi"),
      await cmdRunCode({ ...ctx(), connect: async () => c() }, "return 1"),
      await cmdHistory({ ...ctx(), connect: async () => c() }, "back"),
      // Last: open starts a fresh page, so it clears the saved refs.
      await cmdOpen({ ...ctx(), connect: async () => c() }, "https://x/"),
    ];
    for (const out of outs) expect(out.endsWith(DISMISSED_OUT)).toBe(true);
  });

  test("dialog-accept [text] and dialog-dismiss set the answer for the next dialog and say so", async () => {
    const c = fakeClient();
    expect(await cmdDialog({ ...ctx(), connect: async () => c }, true, "typed")).toBe("next dialog will be accepted");
    expect(await cmdDialog({ ...ctx(), connect: async () => c }, false)).toBe("next dialog will be dismissed");
    expect(c.calls).toEqual([
      ["dialog-answer", [true, "typed"]],
      ["dialog-answer", [false]],
    ]);
    expect(JSON.parse(await cmdDialog({ ...ctx({ json: true }), connect: async () => c }, true))).toEqual({
      ok: true,
      next: "accepted",
    });
  });

  test("dialog-accept [text] and dialog-dismiss are registered commands", async () => {
    const c = fakeClient();
    await findCommand("dialog-accept")!.run({ ...ctx(), connect: async () => c }, { positional: ["typed"], flags: {} });
    await findCommand("dialog-dismiss")!.run({ ...ctx(), connect: async () => c }, { positional: [], flags: {} });
    expect(c.calls).toEqual([
      ["dialog-answer", [true, "typed"]],
      ["dialog-answer", [false]],
    ]);
  });

  test("snapshot prints the queued dialogs after the page lines and still renders the tree", async () => {
    const snap = {
      url: "https://x/",
      title: "X",
      tree: [{ role: "button", name: "go", ref: "e1", children: [] }],
      refs: [],
    };
    const c = fakeClient({ evaluate: () => snap }, { dialogs: [dismissed] });
    const out = await cmdSnapshot({ ...ctx(), connect: async () => c }, {});
    expect(out.startsWith(`### Page\n- Page URL: https://x/\n- Page Title: X\n${DISMISSED_OUT}\n### Snapshot\n`)).toBe(true);
    expect(out).toContain('button "go" [ref=e1]');
    const json = JSON.parse(
      await cmdSnapshot({ ...ctx({ json: true }), connect: async () => fakeClient({ evaluate: () => snap }, { dialogs: [dismissed] }) }, {}),
    );
    expect(json.dialogs).toEqual([{ type: "confirm", message: "sure?", state: "dismissed" }]);
    expect(typeof json.snapshot).toBe("string");
  });

  test("snapshot with no dialogs has no modal state and no dialogs key", async () => {
    const snap = { url: "https://x/", title: "X", tree: [], refs: [] };
    expect(await cmdSnapshot({ ...ctx(), connect: async () => fakeClient({ evaluate: () => snap }) }, {})).not.toContain("Modal state");
    const json = JSON.parse(await cmdSnapshot({ ...ctx({ json: true }), connect: async () => fakeClient({ evaluate: () => snap }) }, {}));
    expect("dialogs" in json).toBe(false);
  });

  test("commands that print no dialogs do not take the daemon's queued reports", async () => {
    const shot = fakeClient({}, { dialogs: [dismissed] });
    await cmdScreenshot({ ...ctx(), connect: async () => shot }, { filename: join(tmpdir(), `bowser-shot-${Date.now()}.png`) });
    expect(shot.reporting).toBe(false);
    const storage = fakeClient({ evaluate: () => ({}) }, { dialogs: [dismissed] });
    await cmdLocalStorageList({ ...ctx(), connect: async () => storage });
    expect(storage.reporting).toBe(false);
  });
});

describe("a failed page command still reports its dialogs", () => {
  const dismissed = {
    type: "confirm" as const,
    message: "sure?",
    state: "dismissed" as const,
    unanswered: true as const,
  };
  const MODAL = '### Modal state\n- ["confirm" dialog with message "sure?"]: dismissed (run dialog-accept before the action to accept it)';

  test("eval that throws after a confirm: the error unchanged, then the report, exit code 2", async () => {
    const c = fakeClient(
      {
        evaluate: () => {
          throw new Error("Error: boom");
        },
      },
      { dialogs: [dismissed] },
    );
    const err = await run([`--session=${session}`, "eval", "confirm('sure?'); throw new Error('boom')"], {
      connect: async () => c,
    }).catch((e) => e);
    expect(reportFailure(err)).toEqual({ stderr: `bowser: Error: boom\n${MODAL}`, code: 2 });
  });

  test("a user error keeps exit code 1 and its message first", async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      updatedAt: Date.now(),
      doc: "d1",
      refs: [{ id: "e1", role: "button", name: "go", tag: "button" }],
    });
    const c = fakeClient({ evaluate: () => null }, { dialogs: [dismissed] });
    const err = await run([`--session=${session}`, "click", "e1"], { connect: async () => c }).catch((e) => e);
    const { stderr, code } = reportFailure(err);
    expect(stderr).toStartWith("bowser: ref 'e1' not found in the current page snapshot.");
    expect(stderr).toEndWith(`\n${MODAL}`);
    expect(code).toBe(1);
  });

  test("a failure with no dialogs prints only the error", async () => {
    const c = fakeClient({
      evaluate: () => {
        throw new Error("Error: boom");
      },
    });
    const err = await run([`--session=${session}`, "eval", "x"], { connect: async () => c }).catch((e) => e);
    expect(reportFailure(err)).toEqual({ stderr: "bowser: Error: boom", code: 2 });
  });
});

describe("fill and type errors never carry the entered text", () => {
  const SECRET = "hunter2-S3cr3t!";
  const dismissed = {
    type: "confirm" as const,
    message: "sure?",
    state: "dismissed" as const,
    unanswered: true as const,
  };
  const MODAL = '### Modal state\n- ["confirm" dialog with message "sure?"]: dismissed (run dialog-accept before the action to accept it)';
  const withheld = (cmd: string) => `${cmd}: the browser's error message was withheld because it contained the entered text`;
  /** A client whose `type` request fails with `message`. */
  const failing = (message: string, opts: Parameters<typeof fakeClient>[1] = {}) =>
    fakeClient(
      {
        evaluate: resolving({ e2: "input" }),
        type: () => {
          throw new Error(message);
        },
      },
      opts,
    );

  beforeEach(async () => {
    await saveState({
      name: session,
      url: "https://x",
      title: "X",
      updatedAt: Date.now(),
      doc: "d1",
      refs: [{ id: "e2", role: "textbox", name: "Password", tag: "input" }],
    });
  });

  const RUNS: Array<[string, string, (c: ReturnType<typeof fakeClient>) => Promise<string>]> = [
    ["fill <ref> <text>", "fill", (c) => cmdFill({ ...ctx(), connect: async () => c }, "e2", SECRET)],
    [
      "fill --stdin",
      "fill",
      (c) =>
        cmdFill({ ...ctx(), connect: async () => c, readStdin: async () => `${SECRET}\n` }, "e2", undefined, {
          stdin: true,
        }),
    ],
    ["type", "type", (c) => cmdType({ ...ctx(), connect: async () => c }, SECRET)],
  ];
  for (const [name, cmd, go] of RUNS) {
    test(`${name}: a browser error containing the text is withheld from stderr`, async () => {
      const err = await go(failing(`failed: ${SECRET}`)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(reportFailure(err)).toEqual({ stderr: `bowser: ${withheld(cmd)}`, code: 2 });
    });

    test(`${name}: the withheld error keeps the dialogs the command answered`, async () => {
      const err = await go(failing(`failed: ${SECRET}`, { dialogs: [dismissed] })).catch((e: unknown) => e);
      expect(reportFailure(err)).toEqual({ stderr: `bowser: ${withheld(cmd)}\n${MODAL}`, code: 2 });
    });

    test(`${name}: an error without the text passes through unchanged`, async () => {
      const err = await go(failing("failed: boom")).catch((e: unknown) => e);
      expect(reportFailure(err)).toEqual({ stderr: "bowser: failed: boom", code: 2 });
    });
  }

  test("an error quoting one line of a multi-line text is withheld, for fill and type", async () => {
    const text = "first-secret\nsecond-secret";
    const fill = await cmdFill({ ...ctx(), connect: async () => failing("failed: second-secret") }, "e2", text).catch((e: unknown) => e);
    expect(reportFailure(fill)).toEqual({ stderr: `bowser: ${withheld("fill")}`, code: 2 });
    const type = await cmdType({ ...ctx(), connect: async () => failing("failed: first-secret") }, text).catch((e: unknown) => e);
    expect(reportFailure(type)).toEqual({ stderr: `bowser: ${withheld("type")}`, code: 2 });
  });
});

describe("an empty --filename (#193)", () => {
  test("is a usage error before any request, in each command that takes one", async () => {
    for (const filename of ["", " "]) {
      for (const cmd of [
        (c: ReturnType<typeof fakeClient>) => cmdSnapshot({ ...ctx(), connect: async () => c }, { filename }),
        (c: ReturnType<typeof fakeClient>) => cmdMarkdown({ ...ctx(), connect: async () => c }, undefined, { filename }),
        (c: ReturnType<typeof fakeClient>) => cmdScreenshot({ ...ctx(), connect: async () => c }, { filename }),
      ]) {
        const c = fakeClient({});
        const err = await cmd(c).catch((e: unknown) => e);
        expect(reportFailure(err)).toEqual({ stderr: "bowser: usage: --filename needs a file name", code: 1 });
        expect(c.calls).toEqual([]);
      }
    }
  });
});

describe("markdown --link-text (#134)", () => {
  test("reaches the page script as the converter's switch, off without the flag", async () => {
    for (const [flags, line] of [
      [{ "link-text": true }, "const linkText = true;"],
      [{}, "const linkText = false;"],
    ] as const) {
      const scripts: string[] = [];
      const c = fakeClient({
        evaluate: (script: string) => {
          scripts.push(script);
          return { markdown: "x", source: "converted", url: "https://x", title: "X" };
        },
      });
      await findCommand("markdown")!.run({ ...ctx(), connect: async () => c }, { positional: [], flags });
      expect(scripts).toHaveLength(1);
      expect(scripts[0]).toContain(line);
    }
  });
});

describe("screenshot --full-page (#373)", () => {
  const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const shot = (fullPage: Partial<FullPageShot>) => fakeClient({ screenshot: (path) => ({ path, fullPage: { height: 4240, width: 1280, ...fullPage } }) });
  const take = (c: ReturnType<typeof fakeClient>, flags: Record<string, string | boolean>, json = false) =>
    findCommand("screenshot")!.run({ ...ctx({ json }), connect: async () => c }, { positional: [], flags: { filename: join(tmp, "full.png"), ...flags } });

  test("the flag reaches the daemon, with --scale and without", async () => {
    const c = shot({});
    expect(await take(c, { "full-page": true })).toBe(`wrote ${join(tmp, "full.png")} (1×1)`);
    await take(c, { "full-page": true, scale: "1" });
    await take(c, {});
    expect(c.calls.filter(([op]) => op === "screenshot").map(([, args]) => args.slice(1))).toEqual([[null, true], [1, true], []]);
  });

  test.each([
    [{ stillLoading: true as const }, "fonts or images still loading"],
    [{ grewTo: 9000 }, "the page grew from 4240 to 9000 px, the image ends at 4240"],
    [{ scroller: "main" }, "<main> scrolls on its own, only its visible part is in the image"],
    [{ pageWidth: 2000 }, "the page is 2000 px wide, the image shows the first 1280"],
  ])("%j is a note in the reply and a field of --json", async (lack, note) => {
    const file = join(tmp, "full.png");
    expect(await take(shot(lack), { "full-page": true })).toBe(`wrote ${file} (1×1); ${note}`);
    expect(JSON.parse(await take(shot(lack), { "full-page": true }, true))).toEqual({ ok: true, filename: file, width: 1, height: 1, ...lack });
  });

  test("an image past Bun.Image's default limit of pixels is still measured", async () => {
    const tall = Buffer.from(PNG_1PX);
    tall.writeUInt32BE(2560, 16);
    tall.writeUInt32BE(200_000, 20);
    expect(await take(fakeClient({ screenshot: () => tall.toString("base64") }), { "full-page": true })).toBe(`wrote ${join(tmp, "full.png")} (2560×200000)`);
  });
});

describe("an action's --diff (#379)", () => {
  const node = (role: string, name: string, more: Partial<AriaNode> = {}): AriaNode => ({ role, name, children: [], ...more });
  const save = node("button", "Save", { ref: "e5", cursor: true });
  const LATER = "nothing changed yet; for text that comes later: bowser wait-for --text <text>";
  const snap = (tree: SnapshotResult["tree"], more: Partial<SnapshotResult> = {}): SnapshotResult => {
    const refs = (items: SnapshotResult["tree"]): Ref[] =>
      items.flatMap((n) => (typeof n === "string" ? [] : [...(n.ref ? [{ id: n.ref, role: n.role, name: n.name, tag: "div" }] : []), ...refs(n.children)]));
    return { url: "https://x/", title: "X", tree, refs: refs(tree), doc: "d", ...more };
  };
  /** A page that answers its snapshots in turn; the session holds the refs e1 to e5 of the document "d". */
  async function page(snaps: (SnapshotResult | Error)[], handlers: FakeHandlers = {}, dialogs?: DialogReport[]) {
    const ref = (id: string, role: string, tag: string): Ref => ({ id, role, name: role, tag });
    const refs = [
      ref("e1", "textbox", "input"),
      ref("e2", "combobox", "select"),
      ref("e3", "checkbox", "input"),
      { ...ref("e5", "button", "button"), name: "Save" },
    ];
    await saveState({ name: session, url: "https://x/", title: "X", refs, doc: "d", updatedAt: 1 });
    const left = [...snaps];
    return fakeClient(
      {
        resolve: () => "#target",
        evaluate: (script) => {
          if (script !== SNAPSHOT_SCRIPT) return { outcome: "set" };
          const next = left.shift()!;
          if (next instanceof Error) throw next;
          return next;
        },
        ...handlers,
      },
      { dialogs },
    );
  }
  let connects = 0;
  const act = (c: FakeClient, name: string, positional: string[], flags: Record<string, boolean> = { diff: true }, json = false) =>
    findCommand(name)!.run({ ...ctx({ json }), connect: async () => (connects++, c) }, { positional, flags });
  const shots = (c: FakeClient) => c.calls.filter(([, args]) => args[0] === SNAPSHOT_SCRIPT).length;
  /** The reply to a click on "Save", in text and under --json, each from a page of its own. */
  const both = async (snaps: (SnapshotResult | Error)[]) => ({
    text: await act(await page(snaps), "click", ["e5"]),
    json: JSON.parse(await act(await page(snaps), "click", ["e5"], { diff: true }, true)) as Record<string, unknown>,
  });
  const today = { ok: true, ref: "e5", element: { role: "button", name: "Save" }, url: "" };

  const SIX = [
    ["click", ["e5"], 'clicked e5 (button "Save")'],
    ["fill", ["e1", "text"], 'filled e1 (textbox "textbox")'],
    ["press", ["Enter"], "pressed Enter"],
    ["select", ["e2", "red"], 'selected e2 -> "red"'],
    ["check", ["e3"], "checked e3"],
    ["uncheck", ["e3"], "unchecked e3"],
  ] as [string, string[], string][];

  test.each(SIX)("%s %j prints its change after today's reply, with a snapshot on each side, all in one connection", async (name, positional, reply) => {
    connects = 0;
    const c = await page([snap([save]), snap([save, node("alert", "Saved", { ref: "e6" })])]);
    expect(await act(c, name, positional)).toBe(`${reply}\n### Changed so far\n+ - alert "Saved" [ref=e6]`);
    expect([shots(c), connects]).toEqual([2, 1]);
    expect([c.calls[0], c.calls.at(-1)]).toEqual([
      ["evaluate", [SNAPSHOT_SCRIPT]],
      ["evaluate", [SNAPSHOT_SCRIPT]],
    ]);
  });

  test.each(SIX)("%s %j without the flag gives today's reply and takes no snapshot", async (name, positional, reply) => {
    const c = await page([]);
    expect(await act(c, name, positional, {})).toBe(reply);
    expect(shots(c)).toBe(0);
  });

  test("gone lines come first, flat and without a ref; an element that stayed has its new line alone", async () => {
    const before = snap([
      node("main", "", { children: [save, node("button", "Undo", { ref: "e6", active: true }), node("list", "", { children: ["Twice", "Twice"] })] }),
    ]);
    const menu = node("menu", "", { ref: "e7", children: [node("menuitem", "As…", { ref: "e8", active: true, covered: true })] });
    const after = snap([
      node("main", "", { children: [{ ...save, expanded: true, children: [menu] }, node("list", "", { children: ["Twice", node("separator", "")] })] }),
    ]);
    const { text, json } = await both([before, after]);
    const added = [
      '  - button "Save" [expanded] [ref=e5] [cursor=pointer]:',
      "    - menu [ref=e7]:",
      '      - menuitem "As…" [active] [covered] [ref=e8]',
      "    - separator",
    ];
    expect(text.split("\n")).toEqual([
      'clicked e5 (button "Save")',
      "### Changed so far",
      '- - button "Undo"',
      "- - text: Twice",
      ...added.map((l) => `+ ${l}`),
    ]);
    expect(json).toEqual({ ...today, changed: { removed: ['- button "Undo"', "- text: Twice"], added } });
  });

  test("an element whose name changed has another ref: a gone line and a new one", async () => {
    const { text, json } = await both([snap([save]), snap([node("button", "Saved", { ref: "e6" })])]);
    expect(text).toBe('clicked e5 (button "Save")\n### Changed so far\n- - button "Save" [cursor=pointer]\n+ - button "Saved" [ref=e6]');
    expect(json).toEqual({ ...today, changed: { removed: ['- button "Save" [cursor=pointer]'], added: ['- button "Saved" [ref=e6]'] } });
  });

  test("equal lines are counted: one that became three is two new ones, three that became one are two gone", async () => {
    const [one, three] = [snap([save, "A"]), snap([save, "A", "A", "A"])];
    expect((await both([one, three])).json.changed).toEqual({ removed: [], added: ["- text: A", "- text: A"] });
    expect((await both([three, one])).json.changed).toEqual({ removed: ["- text: A", "- text: A"], added: [] });
  });

  test("a list whose items only changed places is not reported", async () => {
    const items = [node("listitem", "A", { ref: "e6" }), node("listitem", "B", { ref: "e7" }), "C"];
    expect((await both([snap([save, ...items]), snap([save, ...items.toReversed()])])).text).toBe(`clicked e5 (button "Save")\n${LATER}`);
  });

  test("a name that looks like an attribute is compared and printed as it is", async () => {
    const odd = (name: string) => snap([save, node("heading", name)]);
    const { text } = await both([odd("a [active] [ref=e5]"), odd("a [ref=e5]")]);
    expect(text).toEndWith('- - heading "a [active] [ref=e5]"\n+ - heading "a [ref=e5]"');
  });

  test("where only the focus or a cover moved, nothing changed yet", async () => {
    const { text, json } = await both([
      snap([save, node("link", "A", { active: true })]),
      snap([{ ...save, active: true }, node("link", "A", { covered: true })]),
    ]);
    expect(text).toBe(`clicked e5 (button "Save")\n${LATER}`);
    expect(json).toEqual({ ...today, changed: { removed: [], added: [] } });
  });

  test.each([
    [199, []],
    [299, ["… and 100 more lines: run 'bowser snapshot'"]],
  ])("of a gone line and %p new ones the text prints 200 and --json all", async (n, more) => {
    const { text, json } = await both([snap([save, "old"]), snap([save, ...Array.from({ length: n }, (_, i) => `line ${i}`)])]);
    expect(text.split("\n").slice(201)).toEqual(["+ - text: line 198", ...more]);
    expect(json.changed).toEqual({ removed: ["- text: old"], added: Array.from({ length: n }, (_, i) => `- text: line ${i}`) });
  });

  test.each(["https://x/next", "https://x/"])(
    "another document at %s, from https://x/: its address and no tree, and the session keeps its refs and document",
    async (url) => {
      const other = snap([node("button", "Save", { ref: "e1" })], { url, doc: "other" });
      const { text, json } = await both([snap([save]), other]);
      expect(text).toBe(`clicked e5 (button "Save")\na new page: ${url}; run 'bowser snapshot'`);
      expect(json).toEqual({ ...today, newPage: true });
      const saved = (await loadState(session))!;
      expect([saved.doc, saved.refs.map((r) => r.id)]).toEqual(["d", ["e1", "e2", "e3", "e5"]]);
    },
  );

  test.each([false, true])("with diff %p, a click that opens another page saves its address and title beside the old refs", async (diff) => {
    const other = snap([], { url: "https://x/next", doc: "other" });
    const c = await page([snap([save]), other], { state: () => ({ url: "https://x/next", title: "Next" }) });
    const { refs } = (await loadState(session))!;
    await act(c, "click", ["e5"], { diff });
    expect(await loadState(session)).toEqual({ name: session, url: "https://x/next", title: "Next", refs, doc: "d", updatedAt: expect.any(Number) });
  });

  const SECRET = "hunter2-S3cr3t!";
  const quoting = () => {
    throw new Error(`page error quoting ${SECRET}`);
  };
  const noUrl = { ok: true, ref: "e5", element: { role: "button", name: "Save" } };
  const filled = { ok: true, ref: "e1", element: { role: "textbox", name: "textbox" } };
  /** Each step after the action, and what the action's own JSON still has when it fails. */
  test.each([
    ["click", ["e5"], "state", noUrl],
    ["click", ["e5"], "second snapshot", today],
    ["click", ["e5"], "comparison", today],
    ["click", ["e5"], "save", noUrl],
    ["fill", ["e1", SECRET], "second snapshot", filled],
    ["fill", ["e1", SECRET], "comparison", filled],
    ["fill", ["e1", SECRET], "save", filled],
  ] as const)("%s %j, then a %s that fails: the action's reply without the error's text, and the session as it was", async (name, positional, step, fields) => {
    const second =
      { "second snapshot": new Error(`page error quoting ${SECRET}`), comparison: { ...snap([]), tree: [null as never] } }[step as string] ?? snap([save]);
    for (const json of [false, true]) {
      const c = await page([snap([save]), second], step === "state" ? { state: quoting } : {});
      const { doc, refs } = (await loadState(session))!;
      if (step === "save") await chmod(statePath(session), 0o444);
      try {
        const answer = await act(c, name, [...positional], { diff: true }, json);
        if (json) expect(JSON.parse(answer)).toEqual({ ...fields, changed: null });
        else
          expect(answer).toBe(
            `${name === "click" ? 'clicked e5 (button "Save")' : 'filled e1 (textbox "textbox")'}\nthe changes cannot be listed; run 'bowser snapshot'`,
          );
      } finally {
        await chmod(statePath(session), 0o644);
      }
      expect(await loadState(session)).toMatchObject({ doc, refs });
    }
  });

  test("without the flag a click whose state cannot be read or saved fails with that error", async () => {
    await expect(act(await page([], { state: quoting }), "click", ["e5"], {})).rejects.toThrow("page error quoting");
    const c = await page([]);
    await chmod(statePath(session), 0o444);
    try {
      await expect(act(c, "click", ["e5"], {})).rejects.toThrow("EACCES");
    } finally {
      await chmod(statePath(session), 0o644);
    }
  });

  test("the second snapshot's refs are the session's: a printed one works in the next click", async () => {
    const after = snap([save, node("link", "New", { ref: "e9" })], { url: "https://x/#new", title: "New" });
    await act(await page([snap([save]), after]), "click", ["e5"]);
    expect(await loadState(session)).toEqual({ name: session, url: "https://x/#new", title: "New", refs: after.refs, doc: "d", updatedAt: expect.any(Number) });
  });

  test("a first snapshot that fails is the error, and nothing is done", async () => {
    const c = await page([new Error("page crashed")]);
    await expect(act(c, "click", ["e5"])).rejects.toThrow("page crashed");
    expect(c.calls.map(([op]) => op)).toEqual(["evaluate"]);
  });

  test.each([
    ["ref 'e5' is disabled", { disabled: true }],
    ["ref 'e5' is from a page that is no longer loaded; take a new snapshot", { gone: true }],
    [
      'ref \'e5\' (button "Save") is covered by dialog "Cookies" at its click point; take a new snapshot or close what covers it',
      { covered: { role: "dialog", name: "Cookies", tag: "div" } },
    ],
  ])("an action that fails gives today's error, %s, and takes no second snapshot", async (error, answer) => {
    const c = await page([snap([save])], { resolve: () => answer });
    expect(await act(c, "click", ["e5"]).catch((e: unknown) => reportFailure(e))).toEqual({ stderr: `bowser: ${error}`, code: 1 });
    expect(shots(c)).toBe(1);
  });

  test.each(SIX.filter(([name]) => name !== "press"))(
    "%s %j uses the ref and the document the session had, not the first snapshot's",
    async (name, positional) => {
      const newer = snap(
        [
          node("textbox", "Other", { ref: "e1" }),
          node("combobox", "Other", { ref: "e2" }),
          node("checkbox", "Other", { ref: "e3" }),
          node("link", "Other", { ref: "e5" }),
        ],
        { doc: "newer" },
      );
      const c = await page([newer, newer]);
      await act(c, name, positional);
      const sent = c.calls.filter(([, args]) => args[0] !== SNAPSHOT_SCRIPT);
      expect(JSON.stringify(sent)).not.toMatch(/newer|Other/);
      expect(sent.findLast(([op]) => op === name || op === "click")![1].at(-1)).toBe("d");
    },
  );

  test("a ref the session does not have is refused, though the first snapshot has it", async () => {
    const newer = snap([node("link", "Other", { ref: "e9" })]);
    const missing = await page([newer, newer]);
    await expect(act(missing, "click", ["e9"])).rejects.toThrow("ref 'e9' not found in last snapshot");
  });

  test("a dialog's Modal state stays before the heading, and is in --json", async () => {
    const dialogs: DialogReport[] = [{ type: "alert", message: "hi", state: "accepted" }];
    const snaps = [snap([save]), snap([save, "Done"])];
    expect(await act(await page(snaps, {}, dialogs), "click", ["e5"])).toBe(
      'clicked e5 (button "Save")\n### Modal state\n- ["alert" dialog with message "hi"]: accepted\n### Changed so far\n+ - text: Done',
    );
    expect(JSON.parse(await act(await page(snaps, {}, dialogs), "click", ["e5"], { diff: true }, true))).toEqual({
      ...today,
      changed: { removed: [], added: ["- text: Done"] },
      dialogs,
    });
  });

  test("fill --stdin --diff is a usage error before the input is read or the page touched", async () => {
    const c = await page([]);
    let read = false;
    const readStdin = async () => {
      read = true;
      return "secret";
    };
    const err = await findCommand("fill")!
      .run({ ...ctx(), connect: async () => c, readStdin }, { positional: ["e1"], flags: { stdin: true, diff: true } })
      .catch((e: unknown) => e);
    expect(reportFailure(err)).toEqual({ stderr: "bowser: usage: fill --stdin takes no --diff, which would print the text", code: 1 });
    expect([read, c.calls]).toEqual([false, []]);
  });
});

describe("markdown names citations with no address (#345)", () => {
  const button = (id: string, name: string) => ({ id, role: "button", name, tag: "button" });
  const page = (
    citations: { count: number; panelLinks?: number },
    refs: (ReturnType<typeof button> & { disabled?: true })[] = [
      button("e9", "Sources"),
      button("e12", "Sources"),
      button("e13", "Sources of error"),
      { ...button("e14", "Sources"), role: "heading", tag: "h2" },
      { ...button("e15", "Sources"), disabled: true },
    ],
  ) =>
    fakeClient({
      evaluate: (script) =>
        script === SNAPSHOT_SCRIPT
          ? {
              url: "https://c/s/1",
              title: "C",
              tree: [{ role: "main", name: "", children: refs.map(({ id, tag: _, ...node }) => ({ ...node, ref: id, children: [] })) }],
              refs: refs.map(({ disabled: _, ...ref }) => ref),
              doc: "d",
            }
          : { markdown: "Text", source: "converted", url: "https://c/s/1", title: "C", citations },
    });
  const inSession = (c: ReturnType<typeof fakeClient>, over: Partial<CommandContext> = {}) => ({
    ...ctx({ session: "default" }),
    connect: async () => c,
    ...over,
  });

  test("the count and the last 'Sources' ref end the reply, and the ref is the session's", async () => {
    expect(await cmdMarkdown(inSession(page({ count: 57 })))).toBe(
      "Text\n\n57 citations have no address here: run 'bowser click e12', then 'bowser markdown' again",
    );
    expect((await loadState("default"))!.refs.map((r) => r.id)).toContain("e12");
  });

  test("one citation, in a named session", async () => {
    const c = page({ count: 1 });
    expect(await cmdMarkdown(inSession(c, { session: "app" }))).toBe(
      "Text\n\n1 citation has no address here: run 'bowser -s=app click e12', then 'bowser -s=app markdown' again",
    );
  });

  test.each([
    [18, "18 links are"],
    [1, "1 link is"],
  ])("with the panel open and %p links there is nothing to click", async (panelLinks, links) => {
    expect(await cmdMarkdown(inSession(page({ count: 2, panelLinks })))).toBe(
      `Text\n\n2 citations have no address in the text; the open panel's ${links} at its end. 'bowser press Escape' closes the panel`,
    );
  });

  test("--json has the count with the ref or the links, and the page's text alone", async () => {
    const json = async (c: ReturnType<typeof fakeClient>) => JSON.parse(await cmdMarkdown(inSession(c, { json: true })));
    expect(await json(page({ count: 57 }))).toMatchObject({ markdown: "Text", unresolvedCitations: { count: 57, ref: "e12" } });
    expect((await json(page({ count: 57, panelLinks: 18 }))).unresolvedCitations).toEqual({ count: 57, panelLinks: 18 });
  });

  test("--filename keeps the line out of the file", async () => {
    const filename = join(tmp, "citations.md");
    expect(await cmdMarkdown(inSession(page({ count: 2 })), undefined, { filename })).toBe(
      `wrote ${filename}\n2 citations have no address here: run 'bowser click e12', then 'bowser markdown' again`,
    );
    expect(await Bun.file(filename).text()).toBe("Text\n");
    expect(JSON.parse(await cmdMarkdown(inSession(page({ count: 2 }), { json: true }), undefined, { filename }))).toEqual({
      ok: true,
      filename,
      source: "converted",
      url: "https://c/s/1",
      title: "C",
      unresolvedCitations: { count: 2, ref: "e12" },
    });
  });

  test("no 'Sources' ref in the snapshot, no line, and the session keeps its refs", async () => {
    expect(await cmdMarkdown(inSession(page({ count: 2 }, [button("e13", "Sources of error")]), { session: "kept" }))).toBe("Text");
    expect(await loadState("kept")).toBeNull();
  });

  test("a URL read without a session says to open it, and leaves the default session's refs alone", async () => {
    await seedRefs();
    const seeded = await loadState("default");
    for (const citations of [{ count: 2 }, { count: 2, panelLinks: 3 }]) {
      expect(await cmdMarkdown(inSession(page(citations)), "https://c/s/1")).toBe(
        "Text\n\n2 citations have no address here: open the page with 'bowser open', then run 'bowser markdown'",
      );
      const json = JSON.parse(await cmdMarkdown(inSession(page(citations), { json: true }), "https://c/s/1"));
      expect(json.unresolvedCitations).toEqual({ count: 2 });
    }
    expect(await loadState("default")).toEqual(seeded);
  });
});

describe("markdown <url>", () => {
  const page = (markdown: string) => ({ markdown, source: "converted", url: "https://example.com/a", title: "A" });
  const at = { state: () => ({ url: "https://example.com/a", title: "A" }) };

  test("opens the URL, a scheme added, and saves no session", async () => {
    const c = fakeClient({ ...at, evaluate: () => page("# Read") });
    const session = "default";
    await rm(sessionDir(session), { recursive: true, force: true });
    expect(await cmdMarkdown({ session, json: false, connect: async () => c }, "example.com/a")).toBe("# Read");
    expect(c.calls[0]).toEqual(["navigate", ["https://example.com/a"]]);
    expect(existsSync(sessionDir(session))).toBe(false);
  });

  test("a page still empty after load is read until its text stops changing", async () => {
    const reads = ["", "Loading", "# Done", "# Done", "# Too late"];
    const c = fakeClient({ ...at, evaluate: () => page(reads.shift()!) });
    expect(await cmdMarkdown({ session: "default", json: false, connect: async () => c }, "https://example.com/a")).toBe("# Done");
    expect(reads).toEqual(["# Too late"]);
  });

  test("a transcript that failed to load is not read again, at once or after an empty read", async () => {
    const failed = { ...page(""), source: "transcript", failed: true };
    for (const before of [[], [page("")]]) {
      const reads = [...before, failed, page("# Read again")];
      const c = fakeClient({ ...at, evaluate: () => reads.shift()! });
      const read = cmdMarkdown({ session: "default", json: false, connect: async () => c }, "https://example.com/a");
      await expect(read).rejects.toThrow("markdown: the transcript of https://example.com/a did not load within 5000ms");
      expect(reads).toEqual([page("# Read again")]);
    }
  });

  describe("under a short budget", () => {
    let budget: string | undefined;
    beforeEach(() => {
      budget = process.env.BOWSER_OP_TIMEOUT_MS;
    });
    afterEach(() => {
      if (budget === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
      else process.env.BOWSER_OP_TIMEOUT_MS = budget;
    });

    test.each([
      ["half of what opening it left", "1000", 2, 300],
      ["over at once when opening it left nothing", "300", 1, 1],
      ["5 s without a budget", "0", 5000, 5000],
    ])("the wait for the page's own Markdown is %s", async (_, ms, least, most) => {
      process.env.BOWSER_OP_TIMEOUT_MS = ms;
      const waits: number[] = [];
      const c = fakeClient({
        ...at,
        navigate: () => Bun.sleep(400),
        evaluate: (script: string) => {
          waits.push(Number(/AbortSignal\.timeout\((\d+)\)/.exec(script)?.[1]));
          return page("# Read");
        },
      });
      await cmdMarkdown({ session: "default", json: false, connect: async () => c }, "https://example.com/a");
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThanOrEqual(least);
      expect(waits[0]).toBeLessThanOrEqual(most);
    });

    test("a page that stays empty is reported before the budget ends", async () => {
      process.env.BOWSER_OP_TIMEOUT_MS = "500";
      let lastRead = 0;
      const start = Date.now();
      const c = fakeClient({
        ...at,
        evaluate: () => {
          lastRead = Date.now() - start;
          return page("");
        },
      });
      const out = await cmdMarkdown({ session: "default", json: false, connect: async () => c }, "https://example.com/a");
      expect(out).toBe('markdown: the page has no text ("A", https://example.com/a)');
      expect(lastRead).toBeGreaterThan(200);
      expect(lastRead).toBeLessThan(450);
    });
  });

  test("with -s it is refused, since the page would lack that session's logins", async () => {
    const c = fakeClient({});
    const err = await cmdMarkdown({ session: "app", json: false, connect: async () => c }, "https://example.com").catch((e: unknown) => e);
    expect(reportFailure(err)).toEqual({
      stderr: "bowser: usage: markdown <url> uses no session; to read it in 'app', run 'bowser -s=app goto <url>', then 'bowser -s=app markdown'",
      code: 1,
    });
    expect(c.calls).toEqual([]);
  });
});

describe("wait-for (#114)", () => {
  const USAGE = "usage: bowser wait-for --url <part>, --text <text> or --text-gone <text>, one of them";

  test("two flags, none, or an empty value is a usage error, with no request", async () => {
    const c = fakeClient({});
    for (const opts of [{}, { url: "/a", text: "b" }, { text: "b", textGone: "b" }, { url: "" }, { text: "" }, { textGone: "" }]) {
      const err = await cmdWaitFor({ ...ctx(), connect: async () => c }, opts).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toBe(USAGE);
    }
    expect(c.calls).toEqual([]);
  });

  test("a check that never held says what was awaited, how long it waited and where the page is", async () => {
    const c = fakeClient({
      waitFor: async () => {
        await Bun.sleep(200);
        return { met: false, url: "https://x/home", title: "Home" };
      },
    });
    const err = await cmdWaitFor({ ...ctx(), connect: async () => c }, { text: `it's "done"` }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).not.toBeInstanceOf(UserError);
    const m = (err as Error).message.match(/^wait-for: no text "it's \\"done\\"" after (\d+)ms; the page is at https:\/\/x\/home$/);
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(200);
    expect(Number(m?.[1])).toBeLessThan(10_000);
  });

  test("--text-gone sends its own check, and a text that stayed is named with the wait and the page", async () => {
    const c = fakeClient({ waitFor: () => ({ met: false, url: "https://x/home", title: "Home" }) });
    const err = await run(["wait-for", "--text-gone", "Loading…", "-s", session], { connect: async () => c }).catch((e: unknown) => e);
    expect(c.calls).toContainEqual(["waitFor", ["text-gone", "Loading…"]]);
    expect(err).not.toBeInstanceOf(UserError);
    expect((err as Error).message).toMatch(/^wait-for: text "Loading…" still there after \d+ms; the page is at https:\/\/x\/home$/);
  });

  test("a check that held prints the URL and saves the page to the session state", async () => {
    const c = fakeClient({ waitFor: () => ({ met: true, url: "https://x/moved", title: "Moved" }) });
    const session = ctx().session;
    expect(await cmdWaitFor({ ...ctx(), session, connect: async () => c }, { url: "/moved" })).toBe("https://x/moved");
    expect(c.calls).toContainEqual(["waitFor", ["url", "/moved"]]);
    expect(await loadState(session)).toMatchObject({ url: "https://x/moved", title: "Moved" });
  });
});
