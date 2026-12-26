// The process leak, turned into a test: a daemon whose socket has gone must
// not survive `close`.
//
// This is the reproduction from
// docs/superpowers/specs/2026-09-06-session-liveness-design.md — `close` used
// to connect, swallow the failure, unlink the socket and report success, and
// the running daemon was left holding a browser view that no command could
// reach. Needs a real browser, so it is guarded like the other e2e files:
//
//   BOWSER_E2E=1 bun test tests/e2e-orphan.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cmdClose, cmdOpen } from "../src/commands/navigation.ts";
import { cmdEval } from "../src/commands/scripting.ts";
import { pidPath, socketPath } from "../src/daemon/client.ts";
import { sessionDir } from "../src/state.ts";

const runOrSkip = process.env.BOWSER_E2E === "1" ? describe : describe.skip;

runOrSkip("e2e: an unreachable daemon does not survive close", () => {
  let tmp: string;
  let origHome: string | undefined;
  const session = "orphan";

  beforeAll(async () => {
    origHome = process.env.HOME;
    tmp = await mkdtemp(join(tmpdir(), "bowser-orphan-"));
    process.env.HOME = tmp;
  });

  afterAll(async () => {
    try {
      await cmdClose({ session, json: true });
    } catch {}
    if (origHome !== undefined) process.env.HOME = origHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("close ends a daemon whose socket is gone", async () => {
    await cmdOpen({ session, json: true });
    const pid = Number((await readFile(pidPath(session), "utf8")).trim());
    expect(alive(pid)).toBe(true);

    // The reproduction: the daemon is running, and nothing can reach it.
    await unlink(socketPath(session));

    const out = await cmdClose({ session, json: false });
    expect(out).toContain(`ended unreachable daemon ${pid}`);

    // The point of the whole ticket: no browser left running behind a report
    // of success. SIGTERM is asynchronous, so give the exit a moment.
    for (let i = 0; i < 40 && alive(pid); i++) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
    expect(existsSync(sessionDir(session))).toBe(false);
  }, 120_000);

  test("a daemon no command has used for BOWSER_IDLE_TIMEOUT_MS exits, counted from the last command", async () => {
    const idle = "orphan-idle";
    const prev = process.env.BOWSER_IDLE_TIMEOUT_MS;
    process.env.BOWSER_IDLE_TIMEOUT_MS = "3000";
    try {
      await cmdOpen({ session: idle, json: true });
      const pid = Number((await readFile(pidPath(idle), "utf8")).trim());
      for (let i = 0; i < 2; i++) {
        await Bun.sleep(2000);
        expect(await cmdEval({ session: idle, json: false }, "1 + 1")).toContain("2");
      }
      expect(await cmdEval({ session: idle, json: false }, "new Promise((r) => setTimeout(() => r('done'), 4000))")).toContain("done");
      expect(alive(pid)).toBe(true);
      for (let i = 0; i < 200 && alive(pid); i++) await Bun.sleep(50);
      expect(alive(pid)).toBe(false);
      await expect(cmdEval({ session: idle, json: false }, "1")).rejects.toThrow("run 'bowser open'");
    } finally {
      if (prev === undefined) delete process.env.BOWSER_IDLE_TIMEOUT_MS;
      else process.env.BOWSER_IDLE_TIMEOUT_MS = prev;
      await cmdClose({ session: idle, json: true }).catch(() => {});
    }
  }, 30_000);

  test("a daemon that closes for idleness takes no command while its browser closes", async () => {
    const idle = "orphan-closing";
    const prev = process.env.BOWSER_IDLE_TIMEOUT_MS;
    process.env.BOWSER_IDLE_TIMEOUT_MS = "1000";
    try {
      await cmdOpen({ session: idle, json: true }, "about:blank", { persistent: true });
      const pid = Number((await readFile(pidPath(idle), "utf8")).trim());
      for (let i = 0; i < 1000 && alive(pid) && existsSync(socketPath(idle)); i++) await Bun.sleep(10);
      expect({ alive: alive(pid), socket: existsSync(socketPath(idle)) }).toEqual({ alive: true, socket: false });
    } finally {
      if (prev === undefined) delete process.env.BOWSER_IDLE_TIMEOUT_MS;
      else process.env.BOWSER_IDLE_TIMEOUT_MS = prev;
      await cmdClose({ session: idle, json: true }).catch(() => {});
    }
  }, 30_000);

  test("a daemon whose session dir is deleted exits (ET-58)", async () => {
    const gone = "orphan-dir";
    await cmdOpen({ session: gone, json: true });
    const pid = Number((await readFile(pidPath(gone), "utf8")).trim());
    expect(alive(pid)).toBe(true);
    try {
      await rm(sessionDir(gone), { recursive: true, force: true });
      for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 120_000);

  test("a persistent daemon whose page is stuck exits when its session dir is deleted (ET-58)", async () => {
    const stuck = "orphan-stuck";
    await cmdOpen({ session: stuck, json: true }, "about:blank", { persistent: true });
    const pid = Number((await readFile(pidPath(stuck), "utf8")).trim());
    try {
      await cmdEval({ session: stuck, json: true }, "setTimeout(() => { while (true) {} }, 100)");
      await rm(sessionDir(stuck), { recursive: true, force: true });
      for (let i = 0; i < 200 && alive(pid); i++) await Bun.sleep(50);
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 120_000);
});
