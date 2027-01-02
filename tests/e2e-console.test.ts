// End-to-end: `console` prints what the page wrote to its console (#381).
//
//   BOWSER_E2E=1 bun test tests/e2e-console.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cmdConsole } from "../src/commands/console.ts";
import type { CommandContext } from "../src/commands/context.ts";
import { cmdClose, cmdGoto, cmdHistory, cmdOpen, cmdWaitFor } from "../src/commands/navigation.ts";
import { cmdEval } from "../src/commands/scripting.ts";

const E2E = process.env.BOWSER_E2E === "1";
const run = E2E ? describe : describe.skip;

const PAGE = `<!doctype html><title>Logs</title><script>
console.log("loading", { step: 1 });
console.warn("careful");
console.debug("detail");
console.error("boom", { a: 1 });
</script>`;
const NEXT = `<!doctype html><title>Next</title><script>console.log("next page")</script>`;
const SILENT = `<!doctype html><title>Silent</title><script>
setTimeout(() => { throw new Error("uncaught") });
Promise.reject(new Error("rejected"));
fetch("/500").then(() => setTimeout(() => { console.log("all three happened"); document.body.textContent = "done"; }, 50));
</script><body></body>`;

run("console (#381)", () => {
  let home: string;
  let origHome: string | undefined;
  let server: ReturnType<typeof Bun.serve>;
  const ctx: CommandContext = { session: "e2e-console", json: false };

  beforeAll(async () => {
    origHome = process.env.HOME;
    home = await mkdtemp(join(tmpdir(), "bowser-e2e-console-"));
    process.env.HOME = home;
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/500") return new Response("no", { status: 500 });
        const body = path === "/next" ? NEXT : path === "/silent" ? SILENT : PAGE;
        return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    await cmdOpen(ctx);
  });

  afterAll(async () => {
    try {
      await cmdClose(ctx);
    } catch {}
    process.env.HOME = origHome;
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  test("the messages logged while the page loads, and only the errors on request", async () => {
    await cmdGoto(ctx, `${server.url}`);
    expect(await cmdConsole(ctx)).toBe(
      'Total messages: 4 (Errors: 1, Warnings: 1)\nReturning 3 messages for level "info"\n\n[LOG] loading {"step":1}\n[WARNING] careful\n[ERROR] boom {"a":1}',
    );
    expect(await cmdConsole(ctx, "error")).toBe('Total messages: 4 (Errors: 1, Warnings: 1)\nReturning 1 messages for level "error"\n\n[ERROR] boom {"a":1}');
  });

  test("only what came since the last navigation, also after go-back", async () => {
    await cmdGoto(ctx, `${server.url}first`);
    await cmdGoto(ctx, `${server.url}next`);
    expect(await cmdConsole(ctx)).toBe("Total messages: 1 (Errors: 0, Warnings: 0)\n\n[LOG] next page");
    await cmdHistory(ctx, "back");
    await cmdEval(ctx, `console.info("back again")`);
    expect(await cmdConsole(ctx)).toBe("Total messages: 1 (Errors: 0, Warnings: 0)\n\n[INFO] back again");
  });

  test("an uncaught exception, a rejection and a 500 are not shown, as the help says", async () => {
    await cmdGoto(ctx, `${server.url}silent`);
    await cmdWaitFor(ctx, { text: "done" });
    expect(await cmdConsole(ctx)).toBe("Total messages: 1 (Errors: 0, Warnings: 0)\n\n[LOG] all three happened");
  });
});
