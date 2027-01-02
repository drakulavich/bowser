import { describe, expect, test } from "bun:test";
import { createConsoleLog } from "../src/console-log.ts";

function logAt(maxChars?: number) {
  const clock = { ms: 0 };
  return { clock, log: createConsoleLog(maxChars, () => clock.ms) };
}

describe("console log (#381)", () => {
  test("keeps each call's method and its arguments as one line, warn as warning", () => {
    const { log } = logAt();
    log.add("error", "save failed", { status: 500 }, undefined, null, 3);
    log.add("warn", "careful");
    log.add("log");
    expect(log.read(0)).toEqual({
      messages: [
        { type: "error", text: 'save failed {"status":500} undefined null 3' },
        { type: "warning", text: "careful" },
        { type: "log", text: "" },
      ],
    });
  });

  test("a message logged while the page loads is the new page's, one logged before is not", () => {
    const { clock, log } = logAt();
    clock.ms = 100;
    log.landed();
    clock.ms = 199;
    log.add("log", "old page");
    clock.ms = 200;
    log.add("log", "new page, first script");
    clock.ms = 300;
    log.landed();
    expect(log.read(200).messages).toEqual([{ type: "log", text: "new page, first script" }]);
  });

  test("a page go-back restored starts at its landing", () => {
    const { clock, log } = logAt();
    clock.ms = 20;
    log.add("log", "first visit");
    log.landed();
    clock.ms = 50;
    log.add("log", "the page between");
    log.landed();
    clock.ms = 80;
    log.landed();
    log.add("log", "after go-back");
    expect(log.read(10).messages).toEqual([{ type: "log", text: "after go-back" }]);
  });

  test("past the limit the oldest go, and the read says so for that page alone", () => {
    const { clock, log } = logAt(20);
    for (const ms of [10, 20, 30]) {
      clock.ms = ms;
      log.add("log", `at ${ms} ms`);
    }
    const last = [
      { type: "log", text: "at 20 ms" },
      { type: "log", text: "at 30 ms" },
    ];
    expect(log.read(5)).toEqual({ messages: last.slice(1), dropped: true });
    expect(log.read(20).dropped).toBe(true);
    expect(log.read(21)).toEqual({ messages: last.slice(1) });
  });

  test("a message longer than the limit is dropped too, and the read says so", () => {
    const { log } = logAt(5);
    log.add("error", "a long message");
    expect(log.read(0)).toEqual({ messages: [], dropped: true });
  });
});
