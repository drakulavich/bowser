/** A Clock that starts at 0 and moves only inside `settledAt`, `advance` and `drive`. */
export function manualClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  // A real 0 ms timer, not setImmediate: under some test orders Bun left an immediate waiting in kevent for up to 30 s (#222).
  const drain = () => new Promise<void>((r) => setTimeout(r, 0));
  return {
    now: () => now,
    setTimeout(fn: () => void, ms: number) {
      timers.set(++seq, { at: now + Math.max(0, ms), ms, fn });
      return seq;
    },
    clearTimeout(timer: unknown) {
      timers.delete(timer as number);
    },
    /** Wait, in real time, until a timer of exactly `ms` is pending: the code
     *  under test has reached that wait, whatever its real sockets took. */
    async parked(ms: number, capMs = 4000): Promise<void> {
      const deadline = Date.now() + capMs;
      while (![...timers.values()].some((t) => t.ms === ms)) {
        if (Date.now() > deadline) throw new Error(`no ${ms} ms timer at clock ${now}; pending: ${[...timers.values()].map((t) => t.ms).join(", ")}`);
        await drain();
      }
    },
    /** Move the clock by `ms`, firing what falls due in order. */
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (;;) {
        await drain();
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
    /** Step through a poll of `ms` until `p` settles; answers as `p` does. */
    async drive<T>(p: Promise<T>, ms: number, capMs = 4000): Promise<T> {
      let done = false;
      const end = () => {
        done = true;
      };
      p.then(end, end);
      let deadline = Date.now() + capMs;
      while (!done) {
        if ([...timers.values()].some((t) => t.ms === ms)) {
          await this.advance(ms);
          deadline = Date.now() + capMs;
        } else if (Date.now() > deadline) throw new Error(`still pending at clock ${now} with no ${ms} ms timer`);
        else await drain();
      }
      return p;
    },
    /** Fire timers in order until `p` settles; answers the clock time it settled at. */
    async settledAt(p: Promise<unknown>, capMs = 60_000): Promise<number> {
      let at: number | undefined;
      p.then(
        () => {
          at = now;
        },
        () => {
          at = now;
        },
      );
      for (;;) {
        await drain();
        if (at !== undefined) return at;
        let id: number | undefined;
        for (const [k, t] of timers) if (t.at <= capMs && (id === undefined || t.at < timers.get(id)!.at)) id = k;
        if (id === undefined) throw new Error(`still pending at clock ${now} ms`);
        const t = timers.get(id)!;
        timers.delete(id);
        now = t.at;
        t.fn();
      }
    },
    /** As settledAt, but a rejected `p` fails the caller. */
    async fulfilledAt(p: Promise<unknown>, capMs?: number): Promise<number> {
      const at = await this.settledAt(p, capMs);
      await p;
      return at;
    },
  };
}
