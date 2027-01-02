// The daemon client: socket and pid paths, spawning, the health check, and a
// daemon that goes away mid-request.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, fstatSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { ensureSessionDir, profileDir, saveState, sessionDir, statePath } from "../src/state.ts";

import pkg from "../package.json";
import { reportFailure } from "../src/cli.ts";
import {
  BrowserExited,
  connectOrSpawn,
  type ConnectOptions,
  daemonCommand,
  daemonEnv,
  daemonLogPath,
  DaemonClient,
  DaemonNotAnswering,
  pidPath,
  socketPath,
} from "../src/daemon/client.ts";
import { removePidFileIfOwned } from "../src/daemon/server.ts";
import { claimSession, looksLikeOurDaemon } from "../src/daemon/pidfile.ts";
import { daemonPids, holdSession, killDaemons, waitFor } from "./helpers/daemons.ts";
import { lineSocket } from "./helpers/fake-daemon.ts";
import { manualClock } from "./helpers/manual-clock.ts";

describe("socketPath", () => {
  test("resolves under process.env.HOME at call time", () => {
    const orig = process.env.HOME;
    process.env.HOME = "/tmp/bowser-sockpath-test";
    try {
      expect(socketPath("sess")).toBe("/tmp/bowser-sockpath-test/.bowser/sessions/sess/sock");
    } finally {
      if (orig !== undefined) process.env.HOME = orig;
      else delete process.env.HOME;
    }
  });
});

// `close` and `claimSession` recognise a daemon by its command line. A spawn
// line the identifier cannot read (say, the profile moved to argv after the
// session) makes a live daemon look stale: a racing claim takes its session,
// and `close` refuses to signal it. No other test spawns and then identifies.
// #152: only an upgrade restart sets the new daemon's budget; every other
// spawn passes the caller's environment through.
describe("daemonEnv", () => {
  test("sets, clears or keeps BOWSER_OP_TIMEOUT_MS", () => {
    const prev = process.env.BOWSER_OP_TIMEOUT_MS;
    process.env.BOWSER_OP_TIMEOUT_MS = "200";
    try {
      expect(daemonEnv(undefined, 45000).BOWSER_OP_TIMEOUT_MS).toBe("45000");
      expect(daemonEnv(undefined, 0).BOWSER_OP_TIMEOUT_MS).toBe("0");
      expect("BOWSER_OP_TIMEOUT_MS" in daemonEnv(undefined, null)).toBe(false);
      expect(daemonEnv(undefined).BOWSER_OP_TIMEOUT_MS).toBe("200");
    } finally {
      if (prev === undefined) delete process.env.BOWSER_OP_TIMEOUT_MS;
      else process.env.BOWSER_OP_TIMEOUT_MS = prev;
    }
  });
});

describe("daemonCommand", () => {
  test("is a command line looksLikeOurDaemon recognises, for its session only", () => {
    const line = daemonCommand("sess").join(" ");
    expect(looksLikeOurDaemon(line, "sess")).toBe(true);
    expect(looksLikeOurDaemon(line, "other")).toBe(false);
  });

  test("names a main.ts that exists under a path with a space, # or %", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "bowser-install-path-"));
    try {
      const dir = join(tmp, "in st#all%20");
      const root = join(import.meta.dir, "..");
      await cp(join(root, "src"), join(dir, "src"), { recursive: true });
      await cp(join(root, "package.json"), join(dir, "package.json"));
      const copy = await import(pathToFileURL(join(dir, "src", "daemon", "client.ts")).href);
      const cmd: string[] = copy.daemonCommand("sess");
      expect(existsSync(cmd[1]!)).toBe(true);
      expect(looksLikeOurDaemon(cmd.join(" "), "sess")).toBe(true);
      expect(looksLikeOurDaemon(cmd.join(" "), "other")).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("pidPath", () => {
  test("sits beside the socket, resolved at call time", () => {
    const orig = process.env.HOME;
    process.env.HOME = "/tmp/bowser-pidpath-test";
    try {
      expect(pidPath("sess")).toBe("/tmp/bowser-pidpath-test/.bowser/sessions/sess/pid");
    } finally {
      if (orig !== undefined) process.env.HOME = orig;
      else delete process.env.HOME;
    }
  });
});

describe("pidfile cleanup", () => {
  test("does not remove a replacement daemon's pidfile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bowser-pidfile-"));
    const path = join(dir, "pid");
    try {
      await Bun.write(path, "9999");
      removePidFileIfOwned(path, 4242);
      expect(await Bun.file(path).text()).toBe("9999");
      removePidFileIfOwned(path, 9999);
      expect(await Bun.file(path).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("spawned daemon HOME propagation", () => {
  // Regression guard for the e2e "did not start in time" failure: the daemon is
  // spawned via Bun.spawn, and the e2e suite redirects process.env.HOME *after*
  // process startup. Without an explicit `env`, Bun.spawn inherits the OS environ
  // captured at startup and ignores that runtime mutation — so the daemon resolved
  // socketPath() against the real HOME while the client used the redirected one,
  // and they never met. spawnDaemon must pass `env: { ...process.env }` so a child
  // sees the live HOME. This asserts that exact propagation without a browser.
  test("a child spawned like the daemon sees a runtime HOME mutation", async () => {
    const orig = process.env.HOME;
    const redirected = `/tmp/bowser-home-prop-${Date.now()}`;
    process.env.HOME = redirected;
    try {
      // Mirror spawnDaemon's Bun.spawn options (the load-bearing part: env).
      const child = Bun.spawn({
        cmd: [process.execPath, "-e", "process.stdout.write(process.env.HOME ?? '')"],
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env },
      });
      const seen = await new Response(child.stdout).text();
      await child.exited;
      expect(seen).toBe(redirected);
    } finally {
      if (orig !== undefined) process.env.HOME = orig;
      else delete process.env.HOME;
    }
  });
});

// bowser runs only WebKit's Bun.WebView, which exists only on macOS. The
// daemon would die opening it, seen by the CLI only as "did not start in
// time", so the CLI refuses before it spawns one.
describe("connectOrSpawn on a platform without WebKit", () => {
  let tmp: string;
  let origHome: string | undefined;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-platform-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  for (const platform of ["linux", "win32"]) {
    test(`${platform}: refuses to spawn a daemon, a user error (exit 1)`, async () => {
      const session = `platform-${platform}`;
      const started = Date.now();
      const err = await connectOrSpawn(session, { platform }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect((err as Error).message).toBe("bowser requires macOS (WebKit)");
      expect(reportFailure(err).code).toBe(1);
      // Refused before any spawn: no pidfile, and no wait for a startup timeout.
      expect(await Bun.file(pidPath(session)).exists()).toBe(false);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  }
});

// F7: npm does not enforce `engines.bun`, so an npm install runs on whatever
// Bun is on PATH. A daemon on a Bun without a working Bun.WebView would die
// unseen, and the CLI would print only "did not start in time". The floor is
// read from package.json, so the message follows it.
describe("connectOrSpawn on a Bun below the engines.bun floor", () => {
  let tmp: string;
  let origHome: string | undefined;
  const floor = (pkg as { engines: { bun: string } }).engines.bun;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-bunfloor-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const cases: [string, string, { version: string; webView: boolean }][] = [
    ["an older Bun", "bunfloor-old", { version: "1.0.0", webView: true }],
    ["a Bun without Bun.WebView", "bunfloor-noview", { version: "99.0.0", webView: false }],
  ];
  afterAll(async () => {
    // Only a regression spawns here; never leave its browser running.
    for (const [, session] of cases) await killDaemons(session);
  });
  for (const [label, session, runtime] of cases) {
    test(`${label}: refuses to spawn a daemon, a user error (exit 1)`, async () => {
      const started = Date.now();
      const err = await connectOrSpawn(session, { platform: "darwin", runtime }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect((err as Error).message).toBe(`bowser requires Bun ${floor} (found ${runtime.version})`);
      expect(reportFailure(err).code).toBe(1);
      expect(await Bun.file(pidPath(session)).exists()).toBe(false);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  }
});

// F28: a session whose browser exited refuses every command but `open` and
// `close`, instead of quietly starting a new, empty browser. A session that
// never ran a daemon still starts one on its first command.
describe("connectOrSpawn after the session's browser exited (F28)", () => {
  let tmp: string;
  let origHome: string | undefined;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-crashed-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const crashed = async (session: string, record: { profile?: string | null } = {}): Promise<void> => {
    // What a dead daemon leaves: state.json, a pidfile naming no process, a socket file.
    await saveState({ name: session, url: "http://x/", title: "", refs: [], updatedAt: Date.now(), ...record });
    await Bun.write(pidPath(session), "99999");
    await Bun.write(socketPath(session), "");
  };

  test("refuses, as a user error, and starts nothing", async () => {
    const session = "crashed";
    await crashed(session);
    const started = Date.now();
    // platform: a spawn attempt would fail with its own message, not this one.
    const err = await connectOrSpawn(session, { platform: "linux" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe("session 'crashed' is not open (its browser exited); run 'bowser open'");
    expect(reportFailure(err).code).toBe(1);
    expect((await Bun.file(pidPath(session)).text()).trim()).toBe("99999");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a session with a persistent profile on disk is told to open --persistent (#79)", async () => {
    const session = "crashed-persistent";
    await crashed(session);
    await mkdir(profileDir(session), { recursive: true });
    const err = await connectOrSpawn(session, { platform: "linux" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe(`session '${session}' is not open (its browser exited); run 'bowser open --persistent'`);
  });

  describe("the profile open recorded decides the advice (#93)", () => {
    const refusal = (session: string) =>
      connectOrSpawn(session, { platform: "linux" }).then(
        () => "no refusal",
        (e: unknown) => (e as Error).message,
      );

    test("the default profile: open --persistent", async () => {
      const session = "rec-default";
      await crashed(session, { profile: profileDir(session) });
      expect(await refusal(session)).toBe(`session '${session}' is not open (its browser exited); run 'bowser open --persistent'`);
    });

    test("a custom profile: open --profile=<dir>", async () => {
      const session = "rec-custom";
      const dir = join(tmp, "custom-profile");
      await crashed(session, { profile: dir });
      expect(await refusal(session)).toBe(`session '${session}' is not open (its browser exited); run 'bowser open --profile=${dir}'`);
    });

    test("quotes a custom profile path when the shell would split it", async () => {
      const session = "rec-spaces";
      const dir = join(tmp, "custom profile's");
      await crashed(session, { profile: dir });
      const quoted = `'${dir.replaceAll("'", "'\\''")}'`;
      expect(await refusal(session)).toBe(`session '${session}' is not open (its browser exited); run 'bowser open --profile=${quoted}'`);
    });

    test("#245: a profile that is not a string counts as none", async () => {
      const session = "245-profile-exited";
      await crashed(session);
      await Bun.write(
        join(sessionDir(session), "state.json"),
        JSON.stringify({ name: session, url: "http://x/", title: "", refs: [], updatedAt: 0, profile: {} }),
      );
      expect(await refusal(session)).toBe(`session '${session}' is not open (its browser exited); run 'bowser open'`);
    });

    test("no profile: plain open, even with a profile directory left on disk", async () => {
      const session = "rec-none";
      await crashed(session, { profile: null });
      await mkdir(profileDir(session), { recursive: true });
      expect(await refusal(session)).toBe(`session '${session}' is not open (its browser exited); run 'bowser open'`);
    });
  });

  test("open (reopen) still starts a daemon there", async () => {
    const session = "crashed-open";
    await crashed(session);
    // Past the refusal, the spawn path's own platform check answers.
    await expect(connectOrSpawn(session, { platform: "linux", reopen: true })).rejects.toThrow("bowser requires macOS (WebKit)");
  });

  // ET-63: its socket removed, the daemon runs on, and only close ends it.
  describe("a live daemon of ours that does not accept connections", () => {
    const unreachable = async (session: string) => {
      await crashed(session);
      const holder = await holdSession(session);
      await Bun.write(pidPath(session), String(holder.pid));
      return holder;
    };
    const refusal = (session: string, opts: ConnectOptions) =>
      connectOrSpawn(session, opts).then(
        () => "no refusal",
        (e: unknown) => (e as Error).message,
      );

    test("a command names close, not open", async () => {
      const session = "unreachable-cmd";
      const holder = await unreachable(session);
      try {
        expect(await refusal(session, { platform: "linux" })).toBe(
          `session '${session}' is not reachable: its daemon (pid ${holder.pid}) is running but does not accept connections; run 'bowser close -s ${session}'`,
        );
      } finally {
        holder.kill();
      }
    });

    test("open names close once its new daemon finds the session held", async () => {
      const session = `unreach-${process.pid}`;
      const holder = await unreachable(session);
      try {
        const clock = manualClock();
        const refused = refusal(session, { reopen: true, clock });
        await clock.parked(50);
        // The spawned daemon found the session held, and left.
        expect(await waitFor(async () => (await daemonPids(session)).every((pid) => pid === holder.pid))).toBe(true);
        expect(await clock.drive(refused, 50)).toBe(
          `session '${session}' is not reachable: its daemon (pid ${holder.pid}) is running but does not accept connections; run 'bowser close -s ${session}'`,
        );
      } finally {
        await killDaemons(session);
      }
    }, 15_000);
  });

  test("a session that never ran a daemon still starts one", async () => {
    const session = "never-ran";
    await ensureSessionDir(session);
    await expect(connectOrSpawn(session, { platform: "linux" })).rejects.toThrow("bowser requires macOS (WebKit)");
  });
});

// A daemon can hold a connectable socket and never answer — stopped, or blocked
// in a syscall. Every command goes through this health check, so an unbounded
// wait there hangs the whole CLI, `list` included.
describe("connectOrSpawn health check", () => {
  let tmp: string;
  let origHome: string | undefined;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-wedged-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  test("a socket that accepts and never answers counts as unreachable", async () => {
    const session = "wedged";
    await ensureSessionDir(session);
    const server = Bun.listen({ unix: socketPath(session), socket: { data() {} } });
    try {
      const clock = manualClock();
      // Told apart from a refused connection even when no spawn is wanted:
      // `close` must not treat a running daemon's socket as stale (F3).
      await expect(clock.drive(connectOrSpawn(session, { spawn: false, clock }), 1000)).rejects.toBeInstanceOf(DaemonNotAnswering);
      await expect(clock.drive(connectOrSpawn(session, { clock }), 1000)).rejects.toThrow(/run 'bowser close -s wedged'/);
      expect(clock.now()).toBe(2000);
    } finally {
      server.stop(true);
    }
  }, 15_000);

  test("a daemon that hangs up on the health check is exiting, not stuck: it counts as gone (#378)", async () => {
    const session = "exiting";
    await ensureSessionDir(session);
    const server = Bun.listen({ unix: socketPath(session), socket: { data: (s) => void s.end() } });
    try {
      await expect(connectOrSpawn(session, { spawn: false })).rejects.toThrow(`no daemon for session '${session}'`);
      await Bun.write(statePath(session), "{}");
      await expect(connectOrSpawn(session)).rejects.toBeInstanceOf(BrowserExited);
    } finally {
      server.stop(true);
    }
  });

  test("open spawns no daemon beside one that hangs up: an upgrade restart may be starting its own (#378)", async () => {
    const session = "exiting-open";
    await ensureSessionDir(session);
    const server = Bun.listen({ unix: socketPath(session), socket: { data: (s) => void s.end() } });
    try {
      // Off macOS the spawn path refuses with its own message, so a wrong turn starts no browser.
      await expect(connectOrSpawn(session, { reopen: true, platform: "linux" })).rejects.toBeInstanceOf(DaemonNotAnswering);
    } finally {
      server.stop(true);
    }
  });
});

// A daemon that exits, crashes or is killed mid-request must not leave the
// request hanging: the CLI would stall with nothing to report.
describe("daemon goes away mid-request", () => {
  let tmp: string;
  let origHome: string | undefined;

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-gone-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  /** A fake daemon that answers `ping` and hangs up on any other op. */
  async function listenHangingUpDaemon(session: string) {
    await ensureSessionDir(session);
    return Bun.listen({
      unix: socketPath(session),
      socket: lineSocket((s, line) => {
        const req = JSON.parse(line) as { id: number; op: string };
        if (req.op === "ping") s.write(JSON.stringify({ id: req.id, ok: true, result: pkg.version }) + "\n");
        else s.end();
      }),
    });
  }

  /** How `p` settles within `ms`, as a string, so a hang fails the assertion
   *  instead of stalling the run. */
  async function outcomeWithin(p: Promise<unknown>, ms: number): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<string>((r) => {
      timer = setTimeout(() => r(`still pending after ${ms} ms`), ms);
    });
    try {
      return await Promise.race([
        p.then(
          (v) => `resolved: ${JSON.stringify(v)}`,
          (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
        ),
        pending,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  test("a request in flight fails when its daemon closes the connection", async () => {
    const session = "gone-in-flight";
    const server = await listenHangingUpDaemon(session);
    try {
      const client = await connectOrSpawn(session, { spawn: false });
      try {
        expect(await outcomeWithin(client.request("state"), 1000)).toBe(`rejected: daemon for session '${session}' closed the connection`);
      } finally {
        client.close();
      }
    } finally {
      server.stop(true);
    }
  });

  test("a request after the daemon has gone fails at once", async () => {
    const session = "gone-after";
    const server = await listenHangingUpDaemon(session);
    try {
      const client = await connectOrSpawn(session, { spawn: false });
      try {
        const expected = `rejected: daemon for session '${session}' closed the connection`;
        expect(await outcomeWithin(client.request("state"), 1000)).toBe(expected);
        // Setup, not the pass condition: one hangup delivers `end` and then
        // `close` to the client, and a request issued between the two would be
        // failed by the late `close` rather than by the client knowing it is
        // closed. Bun delivers both within the same I/O turn, so letting the
        // event loop run past them puts this request after the socket is gone.
        await Bun.sleep(50);
        expect(await outcomeWithin(client.request("state"), 1000)).toBe(expected);
      } finally {
        client.close();
      }
    } finally {
      server.stop(true);
    }
  });
});

// F29: the claim a starting daemon makes on its session's pidfile, driven
// through claimSession by helper processes, with no browser. Each helper
// shows in `ps` as one of our daemons, so a winner that stays alive holds
// the session for the others.
describe("session claim (F29)", () => {
  const HELPER = join(import.meta.dir, "helpers", "claim-session.ts");
  let dir: string;
  const spawned: Array<ReturnType<typeof Bun.spawn>> = [];
  let n = 0;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "bowser-claim-"));
  });

  afterAll(async () => {
    for (const p of spawned) p.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });

  const fresh = (content?: string): { pidFile: string; session: string } => {
    const session = `claim${n++}-${process.pid}`;
    const pidFile = join(dir, `${session}.pid`);
    if (content !== undefined) writeFileSync(pidFile, content);
    return { pidFile, session };
  };

  /** A newcomer, paused at `pauseAt` until released. */
  const newcomer = (pidFile: string, session: string, pauseAt = "-") => {
    const p = Bun.spawn([process.execPath, HELPER, pidFile, pauseAt, "/x/src/daemon/main.ts", session], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    spawned.push(p);
    const said = (async () => {
      const { value } = await p.stdout.getReader().read();
      return new TextDecoder().decode(value).trim();
    })();
    return {
      proc: p,
      said,
      paused: () => waitFor(() => existsSync(`${pidFile}.paused-${p.pid}`), 5000),
      release: () => writeFileSync(`${pidFile}.release-${p.pid}`, ""),
    };
  };

  /** A process `ps` shows as our daemon for `session`: a live holder. */
  const liveHolder = async (session: string) => {
    const p = await holdSession(session);
    spawned.push(p);
    return p;
  };

  test("a pidfile that is empty is never removed: no claim is ever written empty", async () => {
    const { pidFile, session } = fresh("");
    expect(await claimSession(pidFile, session)).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
    expect(await Bun.file(pidFile).text()).toBe("");
  });

  test("a pidfile naming a live daemon of ours is never removed", async () => {
    const { pidFile, session } = fresh();
    const holder = await liveHolder(session);
    writeFileSync(pidFile, String(holder.pid));
    expect(await claimSession(pidFile, session)).toBe(false);
    expect(await Bun.file(pidFile).text()).toBe(String(holder.pid));
  });

  test("a stale pidfile (dead pid) is removed and claimed", async () => {
    const { pidFile, session } = fresh("99999");
    const a = newcomer(pidFile, session);
    expect(await a.said).toBe("won");
    expect(await Bun.file(pidFile).text()).toBe(String(a.proc.pid));
  });

  // Two newcomers read the same stale pid; A removes it and claims before B
  // removes. B must re-read under the lock and leave A's claim alone.
  test("a newcomer that read a stale pid leaves the claim made since then alone", async () => {
    const { pidFile, session } = fresh("99999");
    const b = newcomer(pidFile, session, "stale-read");
    expect(await b.paused()).toBe(true);
    const a = newcomer(pidFile, session);
    expect(await a.said).toBe("won");
    b.release();
    expect(await b.said).toBe("lost");
    expect(await Bun.file(pidFile).text()).toBe(String(a.proc.pid));
  });

  // B holds the removal lock, has re-read the stale pid and is about to
  // remove it. A, reading the same stale pid, must not remove and claim in
  // the meantime: B's removal would then take A's claim.
  test("a newcomer does not remove a stale pidfile while another is removing it", async () => {
    const { pidFile, session } = fresh("99999");
    const b = newcomer(pidFile, session, "rechecked");
    expect(await b.paused()).toBe(true);
    const a = newcomer(pidFile, session);
    expect(await a.said).toBe("lost");
    b.release();
    expect(await b.said).toBe("won");
    expect(await Bun.file(pidFile).text()).toBe(String(b.proc.pid));
  });
});

describe("the command budget", () => {
  /** A daemon on a temporary socket that records each request and answers
   *  the first after `firstMs`, the rest at once. */
  async function recordingDaemon(firstMs: number) {
    const dir = await mkdtemp(join(tmpdir(), "bowser-budget-"));
    const path = join(dir, "sock");
    const seen: Array<{ id: number; budgetMs?: number; budgetTotalMs?: number }> = [];
    const server = Bun.listen({
      unix: path,
      socket: lineSocket((s, line) => {
        const req = JSON.parse(line) as { id: number; budgetMs?: number };
        seen.push(req);
        setTimeout(() => s.write(JSON.stringify({ id: req.id, ok: true }) + "\n"), seen.length === 1 ? firstMs : 0);
      }),
    });
    return {
      path,
      seen,
      stop: async () => {
        server.stop(true);
        await rm(dir, { recursive: true, force: true });
      },
    };
  }

  async function withBudget(value: string, run: () => Promise<void>): Promise<void> {
    const orig = process.env.BOWSER_OP_TIMEOUT_MS;
    process.env.BOWSER_OP_TIMEOUT_MS = value;
    try {
      await run();
    } finally {
      if (orig !== undefined) process.env.BOWSER_OP_TIMEOUT_MS = orig;
      else delete process.env.BOWSER_OP_TIMEOUT_MS;
    }
  }

  test("the second request of a command carries the budget left", async () => {
    await withBudget("1000", async () => {
      const d = await recordingDaemon(300);
      const c = new DaemonClient(d.path, "s");
      try {
        await c.connect();
        await c.request("evaluate", ["1"]);
        await c.request("evaluate", ["2"]);
      } finally {
        c.close();
        await d.stop();
      }
      expect(d.seen[0]!.budgetMs).toBeGreaterThan(900);
      expect(d.seen[1]!.budgetMs).toBeLessThanOrEqual(700);
      expect(d.seen[1]!.budgetMs).toBeGreaterThan(0);
      expect(d.seen.map((r) => r.budgetTotalMs)).toEqual([1000, 1000]);
    });
  });

  test("no budgetMs when budgets are off", async () => {
    await withBudget("0", async () => {
      const d = await recordingDaemon(0);
      const c = new DaemonClient(d.path, "s");
      try {
        await c.connect();
        await c.request("evaluate", ["1"]);
      } finally {
        c.close();
        await d.stop();
      }
      expect(d.seen[0]).not.toHaveProperty("budgetMs");
      expect(d.seen[0]).not.toHaveProperty("budgetTotalMs");
    });
  });
});

// #97: with BOWSER_DAEMON_DEBUG=1 the CLI opens daemon.log before Bun.spawn.
// Bun.spawn throws on an env value with a NUL byte, and the live process.env
// goes to the daemon as is.
describe("connectOrSpawn when Bun.spawn throws", () => {
  let tmp: string;
  const orig = { HOME: process.env.HOME, BOWSER_DAEMON_DEBUG: process.env.BOWSER_DAEMON_DEBUG };

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bowser-spawnthrow-"));
    process.env.HOME = tmp;
    process.env.BOWSER_DAEMON_DEBUG = "1";
    process.env.BOWSER_TEST_NUL = "a\0b";
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(orig))
      if (v !== undefined) process.env[k] = v;
      else delete process.env[k];
    delete process.env.BOWSER_TEST_NUL;
    await rm(tmp, { recursive: true, force: true });
  });

  test("closes the daemon log it opened", async () => {
    const err = await connectOrSpawn("spawnthrow", { platform: "darwin" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain("null bytes");
    // Matched by device and inode: other tests' sockets close asynchronously, so a count of /dev/fd moves.
    const log = statSync(daemonLogPath("spawnthrow"));
    const open = readdirSync("/dev/fd").filter((fd) => {
      try {
        const st = fstatSync(Number(fd));
        return st.ino === log.ino && st.dev === log.dev;
      } catch {
        return false;
      }
    });
    expect(open).toEqual([]);
  });
});
