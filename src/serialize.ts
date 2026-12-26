// Primitives for the daemon: run browser operations one at a time (the single
// Bun.WebView can't handle a second evaluate() while one is pending), and bound
// each operation so a wedged WebKit call surfaces as an error instead of hanging.

/** Queues async work so each call runs strictly after the previous one
 *  settles: one operation at a time, across all callers. */
export interface Serializer {
  <T>(task: () => Promise<T>, label?: string): Promise<T>;
  /** The label of the task running now; undefined when none is. The daemon
   *  names it in the error of a request that timed out waiting behind it. */
  readonly running: string | undefined;
}

export function createSerializer(): Serializer {
  let tail: Promise<unknown> = Promise.resolve();
  let running: string | undefined;
  const start = <T>(task: () => Promise<T>, label?: string): Promise<T> => {
    running = label;
    return task().finally(() => {
      running = undefined;
    });
  };
  const serialize = <T>(task: () => Promise<T>, label?: string): Promise<T> => {
    // Run after the previous task settles, regardless of its outcome. Using
    // arrow wrappers (not `tail.then(task, task)`) keeps task zero-arg — a
    // rejection reason can never leak in as an argument.
    const run = tail.then(
      () => start(task, label),
      () => start(task, label),
    );
    // Keep tail's rejection handled so the chain continues; `run` still
    // propagates the rejection to the caller.
    tail = run.catch(() => {});
    return run;
  };
  return Object.defineProperty(serialize, "running", { get: () => running }) as Serializer;
}

/** What bowser's own waits read the time from and wait on; a test passes one it moves by hand. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}
export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export function sleep(ms: number, clock: Clock = REAL_CLOCK): Promise<void> {
  return new Promise((r) => {
    clock.setTimeout(r, ms);
  });
}

/** Reject with a clear, labelled error if `p` does not settle within `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string, clock: Clock = REAL_CLOCK): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = clock.setTimeout(() => reject(new Error(`operation '${label}' timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clock.clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clock.clearTimeout(t);
        reject(e);
      },
    );
  });
}
