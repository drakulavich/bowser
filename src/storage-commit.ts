// Whether WebKit still holds localStorage writes it has not committed, read
// from the SQLite locks on the profile's databases (#61). F_GETLK only asks: it
// takes no lock and creates, recovers and checkpoints nothing, as opening the
// database would.

import { dlopen, ptr } from "bun:ffi";
import { closeSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";

// <sys/fcntl.h> on macOS, and SQLite's lock bytes (os_unix.c, wal.c).
const F_GETLK = 7;
const F_UNLCK = 2;
const F_WRLCK = 3;
const PENDING_AND_RESERVED = { start: 0x40000000, length: 2 };
const ANY_DATABASE_LOCK = { start: 0x40000000, length: 512 };
const WAL_WRITE = { start: 120, length: 1 };

type Held = (path: string, range: { start: number; length: number }) => boolean;

let lockHeld: Held | undefined;

function lockReader(): Held {
  // fcntl is variadic: arm64 macOS reads its third argument from the stack,
  // where the ninth of a plain call goes; x86_64 reads it as the third.
  const { fcntl } = dlopen("libSystem.B.dylib", {
    fcntl: { args: ["i32", "i32", "ptr", "u64", "u64", "u64", "u64", "u64", "ptr"], returns: "i32" },
  }).symbols;
  return (path, { start, length }) => {
    const flock = new Uint8Array(24);
    const view = new DataView(flock.buffer);
    view.setBigInt64(0, BigInt(start), true);
    view.setBigInt64(8, BigInt(length), true);
    view.setInt16(20, F_WRLCK, true);
    const fd = openSync(path, "r");
    try {
      const p = ptr(flock);
      if (fcntl(fd, F_GETLK, p, 0, 0, 0, 0, 0, p) !== 0) throw new Error(`F_GETLK failed on ${path}`);
    } finally {
      closeSync(fd);
    }
    return view.getInt16(20, true) !== F_UNLCK;
  };
}

/** `unknown` unless WebKit has a localStorage database of this profile open:
 *  only that shows it still keeps them where this looks. */
export function storageCommitState(profile: string): "committed" | "pending" | "unknown" {
  try {
    const held = (lockHeld ??= lockReader());
    const origins = join(profile, "Origins");
    let open = false;
    for (const top of readdirSync(origins, { withFileTypes: true })) {
      if (!top.isDirectory()) continue;
      for (const frame of readdirSync(join(origins, top.name))) {
        const db = join(origins, top.name, frame, "LocalStorage", "localstorage.sqlite3");
        try {
          if (!held(db, ANY_DATABASE_LOCK)) continue;
        } catch (err) {
          if (["ENOENT", "ENOTDIR"].includes((err as { code?: string }).code ?? "")) continue;
          throw err;
        }
        open = true;
        if (held(db, PENDING_AND_RESERVED) || held(`${db}-shm`, WAL_WRITE)) return "pending";
      }
    }
    return open ? "committed" : "unknown";
  } catch {
    return "unknown";
  }
}
