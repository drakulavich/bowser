// End-to-end: the actions accept getByRole where they accept a ref (#382).
//
//   BOWSER_E2E=1 bun test tests/e2e-locator.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/cli.ts";

const E2E = process.env.BOWSER_E2E === "1";
const runOrSkip = E2E ? describe : describe.skip;

const PAGE = `<!doctype html><title>Locator</title>
<button onclick="document.title = 'saved'">Save</button>
<button onclick="document.title = 'cancelled'">Cancel order</button>
<button onclick="document.title = 'wrong'">Cancel all</button>
<button style="pointer-events: none">Inert</button>
<input aria-label="Email"><input type="checkbox" aria-label="Agree">
<select aria-label="Color"><option>Red</option><option>Blue</option></select>
<a href="#" onmouseenter="document.title = 'hovered'">Menu</a>`;

runOrSkip("getByRole in place of a ref (#382)", () => {
  let home: string;
  let origHome: string | undefined;
  let server: ReturnType<typeof Bun.serve>;
  const cli = (...argv: string[]) => run(["-s=e2e-locator", ...argv]);

  beforeAll(async () => {
    origHome = process.env.HOME;
    home = await mkdtemp(join(tmpdir(), "bowser-e2e-locator-"));
    process.env.HOME = home;
    server = Bun.serve({ port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
  });

  afterAll(async () => {
    try {
      await cli("close");
    } catch {}
    process.env.HOME = origHome;
    await server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  test("click presses the named button with no snapshot taken before", async () => {
    await cli("open", `${server.url}`);
    expect(await cli("click", "getByRole('button', { name: 'Save' })")).toMatch(/^clicked e\d+ \(button "Save"\)$/);
    expect(await cli("eval", "document.title")).toBe("saved");
  });

  test("two matches click nothing, and a ref they list works", async () => {
    await cli("goto", `${server.url}`);
    const err = await cli("click", `getByRole("button", { name: "cancel" })`).catch((e: Error) => e.message);
    const listed =
      /^getByRole\("button", \{ name: "cancel" \}\) matches 2 elements; use one's ref:\n {2}(e\d+) \(button "Cancel order"\)\n {2}e\d+ \(button "Cancel all"\)$/.exec(
        String(err),
      );
    expect(listed).not.toBeNull();
    expect(await cli("eval", "document.title")).toBe("Locator");
    await cli("click", listed![1]!);
    expect(await cli("eval", "document.title")).toBe("cancelled");
  });

  test("no match names the role and the name", async () => {
    await cli("goto", `${server.url}`);
    await expect(cli("click", "getByRole('link', { name: 'Save' })")).rejects.toThrow(
      `no link named "Save" on the page; run 'bowser snapshot' to see what is there`,
    );
  });

  test("an element that ignores the pointer says so", async () => {
    await cli("goto", `${server.url}`);
    await expect(cli("click", "getByRole('button', { name: 'Inert' })")).rejects.toThrow(
      'button "Inert" takes no action: it has no size or ignores the pointer',
    );
  });

  test("fill, check, uncheck, select and hover take it too", async () => {
    await cli("goto", `${server.url}`);
    await cli("fill", "getByRole('textbox', { name: 'Email' })", "a@b.c");
    await cli("check", "getByRole('checkbox')");
    await cli("select", "getByRole('combobox', { name: 'Color' })", "Blue");
    const state = "[document.querySelector('input').value, document.querySelector('[type=checkbox]').checked, document.querySelector('select').value].join()";
    expect(await cli("eval", state)).toBe("a@b.c,true,Blue");
    await cli("uncheck", "getByRole('checkbox')");
    expect(await cli("eval", state)).toBe("a@b.c,false,Blue");
    await cli("hover", "getByRole('link')");
    expect(await cli("eval", "document.title")).toBe("hovered");
  });
});
