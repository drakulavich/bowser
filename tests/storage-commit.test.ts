import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { storageCommitState } from "../src/storage-commit.ts";

// The lock bytes are read as macOS lays out struct flock; bowser runs nowhere else.
describe.skipIf(process.platform !== "darwin")("storageCommitState", () => {
  let profile: string;
  const holders: Array<{ kill(): void; exited: Promise<number> }> = [];
  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), "bowser-commit-"));
  });
  afterEach(async () => {
    for (const h of holders.splice(0)) {
      h.kill();
      await h.exited;
    }
    rmSync(profile, { recursive: true, force: true });
  });

  /** Another process, as WebKit is, that opens one origin's database and runs `sql`; returns once it has. */
  async function hold(origin: string, sql: string, journal = "wal") {
    const dir = join(profile, "Origins", origin, origin, "LocalStorage");
    mkdirSync(dir, { recursive: true });
    const holder = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "hold-database.ts"), join(dir, "localstorage.sqlite3"), journal, sql], {
      stdout: "pipe",
    });
    holders.push(holder);
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("ready\n");
    return holder;
  }
  const files = () =>
    readdirSync(profile, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name))
      .sort()
      .map((f) => [f, Bun.hash(readFileSync(f))]);

  test("an open database with no transaction is committed", async () => {
    await hold("a", "SELECT * FROM ItemTable");
    expect(storageCommitState(profile)).toBe("committed");
  });

  test.each(["wal", "delete"])("an open write transaction in any database is pending (journal %s)", async (journal) => {
    await hold("a", "SELECT * FROM ItemTable");
    await hold("b", "BEGIN IMMEDIATE", journal);
    expect(storageCommitState(profile)).toBe("pending");
  });

  test("a profile whose databases no process has open is unknown, and is left as it was", async () => {
    const holder = await hold("a", "INSERT INTO ItemTable VALUES ('k', 'v')");
    holder.kill(9);
    await holder.exited;
    const before = files();
    expect(before.length).toBe(3);
    expect(storageCommitState(profile)).toBe("unknown");
    expect(files()).toEqual(before);
  });

  test("a profile without the expected layout is unknown, and nothing is created in it", () => {
    expect(storageCommitState(profile)).toBe("unknown");
    mkdirSync(join(profile, "Origins", "a", "a", "LocalStorage"), { recursive: true });
    expect(storageCommitState(profile)).toBe("unknown");
    expect(files()).toEqual([]);
  });
});
