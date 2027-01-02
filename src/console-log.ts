// What the page wrote to its console, kept by the daemon for `bowser console`.

import type { ConsoleMessage, ConsoleRead } from "./daemon/protocol.ts";

/** A page that logs in a loop would otherwise fill the daemon's memory. */
const MAX_CHARS = 1_000_000;

export interface ConsoleLog {
  add(type: string, ...args: unknown[]): void;
  /** The view landed on a page. */
  landed(): void;
  /** The messages of the page whose parsing began at `started`, in epoch ms. */
  read(started: number): ConsoleRead;
}

const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : (JSON.stringify(arg) ?? "undefined"));

export function createConsoleLog(maxChars = MAX_CHARS, now: () => number = Date.now): ConsoleLog {
  const kept: Array<ConsoleMessage & { at: number }> = [];
  let chars = 0;
  let droppedAt = -Infinity;
  let lastLanding = 0;
  let landingBefore = 0;
  const size = (m: ConsoleMessage) => m.type.length + m.text.length;
  return {
    add(type, ...args) {
      const message = { at: now(), type: type === "warn" ? "warning" : type, text: args.map(textOf).join(" ") };
      kept.push(message);
      chars += size(message);
      while (chars > maxChars && kept.length > 1) {
        const dropped = kept.shift()!;
        chars -= size(dropped);
        droppedAt = dropped.at;
      }
    },
    landed() {
      landingBefore = lastLanding;
      lastLanding = now();
    },
    read(started) {
      // Messages come before the landing that names their page, so the page's own clock tells them from the last page's.
      // A page go-back restored began before the landing before its own: nothing it logged then is new.
      // 1 ms less: a document's times moved by that much between reads (see DOC_ID).
      const from = started < landingBefore ? lastLanding : started - 1;
      const messages = kept.filter((m) => m.at >= from).map(({ type, text }) => ({ type, text }));
      return droppedAt >= from ? { messages, dropped: true } : { messages };
    },
  };
}
