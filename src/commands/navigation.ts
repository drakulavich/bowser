// Navigation and session lifecycle: open, goto, history, close, list.

import { constants, existsSync } from "node:fs";
import { access, readFile, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { str } from "../cli/parser.ts";
import { DaemonNotAnswering, liveDaemonPid, pidPath, socketPath } from "../daemon/client.ts";
import { claimSession, isAlive, isOurDaemon } from "../daemon/pidfile.ts";
import { REAL_CLOCK, sleep, type Clock } from "../serialize.ts";
import { ensureSessionDir, isValidSessionName, loadState, profileDir, saveState, sessionDir, sessionsRoot, statePath, type SessionState } from "../state.ts";
import { claimRestartLock, LOCK, releaseRestartLock } from "./restart-lock.ts";
import { connector, emptyState, reply, replyPage, syncState, withPageClient, type CommandContext, type Command } from "./context.ts";
import { UserError } from "../errors.ts";

/** Fail loud when a real navigation still reports about:blank. The daemon's
 *  state op reads the page's location.href (realUrl), which stays about:blank
 *  when the first navigation never commits, so reaching here with about:blank
 *  is a genuine load failure. */
export function assertNavigated(requested: string, finalUrl: string): void {
  if (requested && requested !== "about:blank" && finalUrl === "about:blank") {
    throw new Error(`navigate: page did not load ${requested} (ended on about:blank)`);
  }
}

/** Hosts that serve plain HTTP by default: a scheme-less URL for one of
 *  them gets `http://`, every other host `https://`. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The schemes WebKit shows a page for. It hands any other to the macOS app registered for it, such as the mail client, and reports nothing (#368). */
const PAGE_SCHEMES = new Set(["http:", "https:", "file:", "data:", "about:", "blob:"]);

/** Add a scheme to a URL typed without one, as playwright-cli does:
 *  `example.com` → `https://example.com`, `localhost:3000/x` →
 *  `http://localhost:3000/x`. A URL has no scheme when `new URL()` rejects it,
 *  or when it starts with `host:port`, which `new URL()` would read as a
 *  scheme (WebKit then times out on `localhost:3000`). Any URL with one of
 *  PAGE_SCHEMES passes through unchanged; another scheme is refused. Unlike playwright-cli, `127.0.0.1` gets
 *  `http://`: its `https://` only fails. */
export function normalizeUrl(url: string): string {
  if (!url) return url;
  const scheme = startsWithHostPort(url) ? undefined : URL.parse(url)?.protocol;
  if (scheme && !PAGE_SCHEMES.has(scheme)) {
    throw new UserError(`usage: '${scheme}' addresses open no page; bowser opens http, https, file, data, about and blob`);
  }
  if (scheme) return url;
  let host = "";
  try {
    host = new URL(`http://${url}`).hostname;
  } catch {
    // Not a URL even with a scheme: https:// it is, and the navigation says why.
  }
  return `${LOCAL_HOSTS.has(host) ? "http" : "https"}://${url}`;
}

/** `localhost:3000`, `example.com:8080/x`, `[::1]:3000`: a host and a numeric
 *  port, then the end, a path, a query or a fragment. The host must be
 *  `localhost`, bracketed IPv6, or contain a dot, so a real scheme with a
 *  number after it (`tel:5551234`) is left alone. */
function startsWithHostPort(url: string): boolean {
  const m = /^(\[[^\]]*\]|[^/:?#]+):\d+(?:[/?#]|$)/.exec(url);
  if (!m) return false;
  const host = m[1]!.toLowerCase();
  return host === "localhost" || host.startsWith("[") || host.includes(".");
}

export interface OpenOptions {
  persistent?: boolean;
  /** Profile directory, relative to the cwd; implies `persistent` and wins over it. */
  profile?: string;
  /** Not a flag: the budget an upgrade restart gives the new daemon (#152). */
  daemonBudgetMs?: number | null;
}

export async function cmdOpen(ctx: CommandContext, typed?: string, opts: OpenOptions = {}): Promise<string> {
  const url = typed === undefined ? undefined : normalizeUrl(typed);
  // The parser accepts `--profile=`; treating it as absent would quietly
  // start an ephemeral session the caller believes is persistent.
  if (opts.profile !== undefined && !opts.profile.trim()) {
    throw new UserError("usage: --profile needs a directory, e.g. --profile=./profile");
  }
  await ensureSessionDir(ctx.session);
  const profile = opts.profile !== undefined ? resolve(opts.profile) : opts.persistent ? profileDir(ctx.session) : undefined;
  // The directory is created only when a new daemon is spawned for it
  // (spawnDaemon), so a refused open (below) leaves nothing behind.
  return withPageClient(
    url ? { ...ctx, navigates: profile ? { profile } : {} } : ctx,
    async (c) => {
      const before = await c.request("state");
      // The store is fixed when the daemon starts. A daemon that was already
      // running may have another one, and navigating it would silently lose
      // the persistence asked for, so refuse before touching the page.
      if (profile && before.profile !== profile) {
        throw new UserError(`usage: session '${ctx.session}' is already open with a different profile; run 'bowser close' first`);
      }
      if (url) {
        const saved = await loadState(ctx.session);
        await saveState({
          ...(saved ?? { name: ctx.session, url: before.url, title: before.title, refs: [], updatedAt: Date.now() }),
          profile: before.profile ?? null,
        });
        await c.request("navigate", [url]);
      }
      const state = url ? await c.request("state") : before;
      if (url) assertNavigated(url, state.url);
      const next: SessionState = {
        name: ctx.session,
        url: state.url,
        title: state.title,
        refs: [],
        updatedAt: Date.now(),
        profile: state.profile ?? null,
      };
      await saveState(next);
      const text = url ? `opened ${state.url}  "${state.title}"` : `session '${ctx.session}' ready`;
      return replyPage(ctx, c, { ok: true, url: state.url, title: state.title }, text);
    },
    { profile, reopen: true, ...(opts.daemonBudgetMs !== undefined && { daemonBudgetMs: opts.daemonBudgetMs }) },
  );
}

export async function cmdGoto(ctx: CommandContext, typed: string): Promise<string> {
  if (!typed) throw new UserError("usage: bowser goto <url>");
  const url = normalizeUrl(typed);
  const prev = (await loadState(ctx.session)) ?? emptyState(ctx.session);
  return withPageClient({ ...ctx, navigates: {} }, async (c) => {
    // Before navigating: a save that fails after it reports a navigation that happened (ET-60).
    if (existsSync(statePath(ctx.session))) await access(statePath(ctx.session), constants.W_OK);
    await c.request("navigate", [url]);
    const state = await c.request("state");
    assertNavigated(url, state.url);
    await syncState(prev, state);
    return replyPage(ctx, c, { ok: true, url: state.url }, `navigated to ${state.url}`);
  });
}

const WAIT_FOR_USAGE = "usage: bowser wait-for --url <part>, --text <text> or --text-gone <text>, one of them";

/** Wait until the page's URL or its visible text contains a value (#114), or the text no longer does. */
export async function cmdWaitFor(ctx: CommandContext, opts: { url?: string; text?: string; textGone?: string }): Promise<string> {
  if ([opts.url, opts.text, opts.textGone].filter((v) => v !== undefined).length !== 1) throw new UserError(WAIT_FOR_USAGE);
  const kind = opts.url !== undefined ? "url" : opts.text !== undefined ? "text" : "text-gone";
  const value = (opts.url ?? opts.text ?? opts.textGone)!;
  if (!value) throw new UserError(WAIT_FOR_USAGE);
  const prev = (await loadState(ctx.session)) ?? emptyState(ctx.session);
  const started = Date.now();
  return withPageClient(ctx, async (c) => {
    const { met, url, title } = await c.request("waitFor", [kind, value]);
    if (!met) {
      const text = JSON.stringify(value);
      const what = { url: `no URL containing '${value}'`, text: `no text ${text}`, "text-gone": `text ${text} still there` }[kind];
      throw new Error(`wait-for: ${what} after ${Date.now() - started}ms; the page is at ${url}`);
    }
    await syncState(prev, { url, title });
    return replyPage(ctx, c, { ok: true, url }, url);
  });
}

export async function cmdHistory(ctx: CommandContext, which: "back" | "forward" | "reload"): Promise<string> {
  const prev = (await loadState(ctx.session)) ?? emptyState(ctx.session);
  return withPageClient(ctx, async (c) => {
    await c.request(which, []);
    const state = await c.request("state");
    await syncState(prev, state);
    const text = which === "reload" ? `reloaded ${state.url}` : `${which} -> ${state.url}`;
    return replyPage(ctx, c, { ok: true, url: state.url }, text);
  });
}

export async function cmdClose(ctx: CommandContext, opts: { name?: string; all?: boolean } = {}, proc: ProcessOps = realProcess): Promise<string> {
  if (opts.all) return closeAll(ctx, proc);
  return closeOne(ctx, opts.name ?? ctx.session, proc);
}

/** The three process facts `close` needs, injectable so the paths that decide
 *  whether to signal can be tested without a real daemon to kill. */
export interface ProcessOps {
  alive: (pid: number) => boolean;
  ours: (pid: number, session: string) => Promise<boolean>;
  term: (pid: number) => void;
  /** How long a daemon gets to disappear, per attempt. */
  graceMs: number;
}

const realProcess: ProcessOps = {
  alive: isAlive,
  ours: isOurDaemon,
  term(pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  },
  graceMs: 2000,
};

async function readPidFile(path: string): Promise<number | null> {
  try {
    const pid = Number((await readFile(path, "utf8")).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Poll until `pid` is gone, up to the grace period, and report whether it went. */
async function waitGone(proc: ProcessOps, pid: number, clock: Clock = REAL_CLOCK): Promise<boolean> {
  const deadline = clock.now() + proc.graceMs;
  while (clock.now() < deadline) {
    if (!proc.alive(pid)) return true;
    await sleep(25, clock);
  }
  return !proc.alive(pid);
}

export async function stopDaemon(
  ctx: CommandContext,
  session: string,
  proc: ProcessOps = realProcess,
): Promise<{ pid: number | null; ended: boolean; answered: boolean }> {
  const pid = await readPidFile(pidPath(session));
  let answered = false;

  // Ask the daemon to stop, whatever its version: an upgrade can leave an
  // older one running (F2). Failing to connect is not yet an error: the daemon
  // may be gone already, or unreachable while still running — which is the case
  // the pid below exists to settle, and which used to be reported as success.
  try {
    const client = await connector(ctx)(session, { spawn: false, anyVersion: true });
    try {
      await client.request("shutdown");
      answered = true;
    } finally {
      client.close();
    }
  } catch (err) {
    // A daemon that accepted and never answered is still running. With no
    // pid to confirm it gone (bowser 0.5 wrote none), removing its session
    // would orphan it and report success (F3).
    if (err instanceof DaemonNotAnswering && pid === null) {
      throw new Error(
        `close: session '${session}' has no pidfile (a daemon from bowser 0.5 or older) and its daemon did not answer; ` +
          `find it with 'pgrep -fl -- "--daemon ${session}"', end it, then run close again`,
      );
    }
  }

  // Remove the socket file.
  try {
    await unlink(socketPath(session));
  } catch {}

  let ended = false;
  if (pid !== null && !(await waitGone(proc, pid, ctx.clock))) {
    // Still running after being asked to stop, or never reachable to ask.
    if (!(await proc.ours(pid, session))) {
      // Either the number was reused and our daemon is long gone, or the
      // process is ours and could not be identified. Those are not
      // distinguishable from here, and signalling on a guess is the one thing
      // this command must never do — so nothing is removed and nothing is
      // claimed. Deleting the pidfile is the way out of a reused number.
      throw new Error(
        `close: pid ${pid} recorded for session '${session}' is running but does not look ` +
          `like a bowser daemon; if it is unrelated, delete ${pidPath(session)} and retry`,
      );
    }
    proc.term(pid);
    ended = true;
    if (!(await waitGone(proc, pid, ctx.clock))) {
      throw new Error(`close: daemon for session '${session}' (pid ${pid}) is still running`);
    }
  }

  return { pid, ended, answered };
}

/** Exported for tests, which supply their own `proc` to exercise the paths that
 *  decide whether to signal a pid. `cmdClose` is the command entry point. */
export async function closeOne(ctx: CommandContext, session: string, proc: ProcessOps = realProcess, claim = claimSession): Promise<string> {
  return (await closeSession(ctx, session, proc, claim)).text;
}

/** `open` is false for a session with no state, pid, socket or daemon: a
 *  name never opened, or a directory a refused start left (ET-28). */
async function closeSession(ctx: CommandContext, session: string, proc: ProcessOps, claim = claimSession): Promise<{ text: string; open: boolean }> {
  // An upgrade restart holds the lock from its stop to its open (ET-32).
  const locked = await claimRestartLock(session, claim, ctx.clock);
  try {
    return await closeLocked(ctx, session, proc, locked);
  } finally {
    if (locked) releaseRestartLock(session);
  }
}

async function closeLocked(ctx: CommandContext, session: string, proc: ProcessOps, locked: boolean): Promise<{ text: string; open: boolean }> {
  const files = [statePath(session), pidPath(session), socketPath(session)].some((p) => existsSync(p));
  const { pid, ended, answered } = await stopDaemon(ctx, session, proc);
  const open = files || answered;

  // A concurrent `open` can start a replacement daemon while the steps above
  // are waiting. Removing the directory then deletes the newcomer's socket and
  // pidfile while it runs — the very orphan this command exists to prevent.
  const current = await readPidFile(pidPath(session));
  if (current !== null && current !== pid && proc.alive(current)) {
    throw new Error(`close: session '${session}' was reopened while closing (pid ${current}); left it running`);
  }

  // The directory outlives nothing now: keeping it is what let closed sessions
  // accumulate, and after close there is no state left in it worth reading.
  const dir = sessionDir(session);
  try {
    if (locked) {
      // The lock goes last, so a restart waiting on it finds no daemon to restart.
      const entries = await readdir(dir).catch((e: { code?: string }) => {
        if (e.code === "ENOENT") return [] as string[];
        throw e;
      });
      await Promise.all(entries.filter((e) => e !== LOCK).map((e) => rm(join(dir, e), { recursive: true, force: true })));
      releaseRestartLock(session);
      await rmdir(dir).catch((e: { code?: string }) => {
        // A restart claimed the lock in between: it spawns nothing.
        if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e;
      });
    } else {
      await rm(dir, { recursive: true, force: true });
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `close: session '${session}' is stopped, but ${dir} could not be removed: ${reason}; make it writable, then run 'bowser close -s ${session}' again`,
    );
  }

  if (!open) return { open, text: reply(ctx, { ok: true, session, ended, open }, `session '${session}' is not open`) };
  const text = ended ? `closed session '${session}' (ended unreachable daemon ${pid})` : `closed session '${session}'`;
  return { open, text: reply(ctx, { ok: true, session, ended, open }, text) };
}

/** A directory under the sessions root whose name predates the naming rule,
 *  so `sessionDir` refuses it. The name came from `readdir` of the root, so the
 *  path cannot escape it. Its daemon cannot be reached (`socketPath` refuses the
 *  name too) or identified from `ps` (the name may hold spaces), so it is never
 *  signalled: a live recorded pid leaves the directory for a person. */
async function closeLegacy(name: string): Promise<boolean> {
  const dir = join(sessionsRoot(), name);
  const open = ["state.json", "pid", "sock"].some((f) => existsSync(join(dir, f)));
  const pid = await readPidFile(join(dir, "pid"));
  if (pid !== null && realProcess.alive(pid)) {
    throw new Error(`close: pid ${pid} recorded for legacy session ${JSON.stringify(name)} is running`);
  }
  // A legacy daemon may predate pidfiles. Its socket is not enough to identify
  // a process safely, but it is enough to avoid deleting the only path back to
  // one that may still be alive.
  if (pid === null && (await Bun.file(join(dir, "sock")).exists())) {
    throw new Error(`close: legacy session ${JSON.stringify(name)} has no pidfile but still has a socket`);
  }
  await rm(dir, { recursive: true, force: true });
  return open;
}

/** Close every session, trying each whatever the others do. A session it
 *  could not close fails the command with the reason a single `close` of it
 *  gives, which is a runtime error (exit 2); the sessions it did close are
 *  listed in the same message (F31). */
/** Every directory under the sessions root; none when there is no root. */
async function sessionNames(): Promise<string[]> {
  try {
    const entries = await readdir(sessionsRoot(), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function closeAll(ctx: CommandContext, proc: ProcessOps): Promise<string> {
  const names = await sessionNames();
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        const open = isValidSessionName(name) ? (await closeSession(ctx, name, proc)).open : await closeLegacy(name);
        return { name, open, error: undefined };
      } catch (err) {
        return { name, open: true, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  const closed = results.filter((r) => r.error === undefined && r.open).map((r) => r.name);
  const failed = results.filter((r) => r.error !== undefined).map((r) => `- ${r.name}: ${r.error}`);
  const done = closed.length > 0 ? `closed ${closed.length} ${closed.length === 1 ? "session" : "sessions"}: ${closed.join(", ")}` : "";
  if (failed.length > 0) {
    const word = failed.length === 1 ? "session" : "sessions";
    throw new Error(`close --all: ${done ? `${done}; ` : ""}failed ${failed.length} ${word}:\n${failed.join("\n")}`);
  }
  if (ctx.json) return JSON.stringify({ ok: true, closed, failed: [] });
  return done || "no sessions to close";
}

/** A session is live when its daemon answers, whatever its version (F2). The
 *  socket file alone is not enough — a stale socket outlives a crashed daemon —
 *  and a pid alone is not either, since an orphan holds no socket. The
 *  connector's own `ping` is the probe: it is bounded, and on the urgent lane,
 *  so a busy daemon still answers and reads as live, which is correct. A second
 *  probe raced against a sleep kept `list` alive for the sleep (F32).
 *  False for a live daemon of ours that does not answer (ET-64), undefined for no daemon. */
async function isLive(ctx: CommandContext, session: string): Promise<boolean | undefined> {
  try {
    (await connector(ctx)(session, { spawn: false, anyVersion: true })).close();
    return true;
  } catch {
    try {
      return (await liveDaemonPid(session)) === null ? undefined : false;
    } catch {
      return undefined;
    }
  }
}

export async function cmdList(ctx: CommandContext): Promise<string> {
  const names = await sessionNames();
  // A directory is not a session an agent can use, so every name is probed.
  // Concurrently: one dead session waits out a connect, and serially that cost
  // would multiply by however many directories have accumulated.
  const live = await Promise.all(names.map((n) => isLive(ctx, n)));
  const rows = names.flatMap((name, i) => (live[i] === undefined ? [] : [{ name, answering: live[i] }]));
  if (ctx.json) return JSON.stringify(rows);
  return rows.map((r) => (r.answering ? r.name : `${r.name} (not answering; run 'bowser close -s ${r.name}')`)).join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "open",
    summary: "Start or attach to a session; navigate if a URL is given",
    positional: [{ name: "url", required: false }],
    flags: [
      { name: "persistent", kind: "boolean" },
      { name: "profile", kind: "string" },
    ],
    run: (ctx, a) =>
      cmdOpen(ctx, a.positional[0], {
        persistent: Boolean(a.flags.persistent),
        profile: str(a.flags, "profile"),
      }),
  },
  {
    name: "goto",
    summary: "Navigate the current session to a URL",
    positional: [{ name: "url", required: true }],
    flags: [],
    run: (ctx, a) => cmdGoto(ctx, a.positional[0] ?? ""),
  },
  {
    name: "wait-for",
    summary: "Wait until the page URL or its visible text contains a value, or until a text is gone",
    positional: [],
    flags: [
      { name: "url", kind: "string" },
      { name: "text", kind: "string" },
      { name: "text-gone", kind: "string" },
    ],
    run: (ctx, a) => cmdWaitFor(ctx, { url: str(a.flags, "url"), text: str(a.flags, "text"), textGone: str(a.flags, "text-gone") }),
  },
  {
    name: "close",
    summary: "Close a session and remove its data (or all with --all)",
    positional: [{ name: "session", required: false }],
    flags: [{ name: "all", kind: "boolean" }],
    run: (ctx, a) => cmdClose(ctx, { name: a.positional[0], all: Boolean(a.flags.all) }),
  },
  {
    name: "go-back",
    summary: "Navigate back in history",
    positional: [],
    flags: [],
    run: (ctx) => cmdHistory(ctx, "back"),
  },
  {
    name: "go-forward",
    summary: "Navigate forward in history",
    positional: [],
    flags: [],
    run: (ctx) => cmdHistory(ctx, "forward"),
  },
  {
    name: "reload",
    summary: "Reload the current page",
    positional: [],
    flags: [],
    run: (ctx) => cmdHistory(ctx, "reload"),
  },
  {
    name: "list",
    summary: "List sessions whose daemon is running, marking one that does not answer",
    positional: [],
    flags: [],
    run: (ctx) => cmdList(ctx),
  },
];
