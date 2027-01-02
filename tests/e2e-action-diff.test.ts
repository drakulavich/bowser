// An action's --diff against the real browser (#379): one test per page example of the spec.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { CommandContext } from "../src/commands/context.ts";
import { cmdCheck, cmdClick, cmdFill, cmdPress, cmdSelect, cmdUncheck } from "../src/commands/interaction.ts";
import { cmdClose, cmdOpen, cmdWaitFor } from "../src/commands/navigation.ts";
import { cmdSnapshot } from "../src/commands/snapshot.ts";
import { loadState } from "../src/state.ts";

const PAGE = `<!doctype html><title>diff</title>
<button onclick="this.setAttribute('aria-expanded', true); menu.hidden = false">Code</button>
<ul id="menu" hidden><li><button onclick="copied.textContent = 'copied'">Copy address</button></li></ul>
<p id="copied">not yet</p>
<label><input type="checkbox"> Buy milk</label>
<button onclick="setTimeout(() => { late.textContent = 'It came' }, 500)">Ask</button><p id="late"></p>
<a href="/next">Next page</a> <a href="#part">To the part</a>
<button onclick="twice.lastChild.remove()">Drop one</button><div id="twice">Twice<hr>Twice</div>
<button onclick="for (let i = 0; i < 300; i++) many.append(document.createElement('hr'))">Many</button><div id="many"></div>
<label>Password <input type="password"></label>
<label>City <input></label>
<label>Color <select><option>red</option><option>green</option></select></label>
<button onclick="this.remove()">Remove me</button>
<button onclick="this.textContent = 'Saved'">Save</button>
<button disabled>Disabled</button>
<h2 id="part">Part</h2>`;
const LATER = "nothing changed yet; for text that comes later: bowser wait-for --text <text>";

const E2E = process.env.BOWSER_E2E === "1";
describe.skipIf(!E2E)("e2e: an action's --diff", () => {
  const ctx: CommandContext = { session: "action-diff", json: false };
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: (req) =>
        new Response(new URL(req.url).pathname === "/next" ? "<!doctype html><title>next</title><button>Code</button>" : PAGE, {
          headers: { "content-type": "text/html" },
        }),
    });
  });
  afterAll(async () => {
    try {
      await cmdClose(ctx);
    } finally {
      void server.stop(true);
    }
  });

  /** Opens the page and answers the refs of its elements by name. */
  async function open(): Promise<(name: string) => string> {
    await cmdOpen(ctx, `${server.url}`);
    await cmdSnapshot(ctx);
    const { refs } = (await loadState(ctx.session))!;
    return (name) => refs.find((r) => r.name === name)!.id;
  }
  /** The reply's lines after the first, the action's own. */
  const after = (reply: string) => reply.split("\n").slice(1);

  test("a menu that opens: the button's new line and the menu's, and a ref from them works in the next click", async () => {
    const ref = await open();
    const lines = after(await cmdClick(ctx, ref("Code"), true));
    expect(lines.map((l) => l.replace(/ref=e\d+/, "ref=eN"))).toEqual([
      "### Changed so far",
      '+   - button "Code" [expanded] [ref=eN]',
      "+   - list [ref=eN]:",
      "+     - listitem [ref=eN]:",
      '+       - button "Copy address" [ref=eN]',
    ]);
    expect(lines[1]).toContain(`[ref=${ref("Code")}]`);
    const copy = /"Copy address" \[ref=(e\d+)\]/.exec(lines.at(-1)!)![1]!;
    expect(after(await cmdClick(ctx, copy, true))).toEqual(["### Changed so far", expect.stringMatching(/- paragraph \[ref=e\d+\]: copied$/)]);
  }, 30_000);

  test("check, uncheck, select and press print what they changed", async () => {
    const ref = await open();
    const [box, color, city] = [ref("Buy milk"), ref("Color"), ref("City")];
    expect(after(await cmdCheck(ctx, box, true))).toEqual(["### Changed so far", expect.stringMatching(/^\+ .*- checkbox "Buy milk" \[checked\]/)]);
    expect(after(await cmdUncheck(ctx, box, true))).toEqual(["### Changed so far", expect.stringMatching(/^\+ .*- checkbox "Buy milk" (?!\[checked\])/)]);
    expect(after(await cmdSelect(ctx, color, "green", true))).toContainEqual(expect.stringContaining('option "green" [selected]'));
    await cmdClick(ctx, city);
    expect(after(await cmdPress(ctx, "x", true))).toEqual(["### Changed so far", expect.stringMatching(/^\+ .*- textbox "City" .*: x$/)]);
  }, 30_000);

  test("a click that only moves the focus changed nothing yet", async () => {
    const ref = await open();
    expect(after(await cmdClick(ctx, ref("City"), true))).toEqual([LATER]);
    expect(await cmdSnapshot(ctx)).toContain('textbox "City" [active]');
  }, 30_000);

  test("text that comes 500 ms later is not there yet, and wait-for finds it", async () => {
    const ref = await open();
    expect(after(await cmdClick(ctx, ref("Ask"), true))).toEqual([LATER]);
    await cmdWaitFor(ctx, { text: "It came" });
    expect(await cmdSnapshot(ctx)).toContain(": It came");
  }, 30_000);

  test("a link to another page names it, and an old ref is refused there, though the page has one of that name", async () => {
    const ref = await open();
    expect(after(await cmdClick(ctx, ref("Next page"), true))).toEqual([`a new page: ${server.url}next; run 'bowser snapshot'`]);
    await expect(cmdClick(ctx, ref("Code"), true)).rejects.toThrow(`ref '${ref("Code")}' is from a page that is no longer loaded; take a new snapshot`);
  }, 30_000);

  test("a link to a part of the page is not a new page", async () => {
    const ref = await open();
    expect(after(await cmdClick(ctx, ref("To the part"), true))).toEqual([LATER]);
  }, 30_000);

  test("of two equal lines without a ref, the one removed is printed once", async () => {
    const ref = await open();
    expect(after(await cmdClick(ctx, ref("Drop one"), true))).toEqual(["### Changed so far", "- - text: Twice"]);
  }, 30_000);

  test("300 new lines: 200, and how many more there are", async () => {
    const ref = await open();
    const lines = after(await cmdClick(ctx, ref("Many"), true));
    expect(lines).toHaveLength(202);
    expect(lines.at(-1)).toMatch(/^… and 10\d more lines: run 'bowser snapshot'$/);
  }, 30_000);

  test("a password is nowhere in the reply, in text or --json, and another field's text is", async () => {
    const ref = await open();
    const secret = "hunter2-secret";
    expect(await cmdFill(ctx, ref("Password"), secret, { diff: true })).not.toContain(secret);
    expect(await cmdFill({ ...ctx, json: true }, ref("Password"), `${secret}!`, { diff: true })).not.toContain(secret);
    expect(await cmdFill(ctx, ref("City"), "Oslo", { diff: true })).toMatch(/textbox "City" .*: Oslo$/m);
  }, 30_000);

  test("a button that changes its own name: the old line, and the new one with a ref of its own", async () => {
    const ref = await open();
    const lines = after(await cmdClick(ctx, ref("Save"), true));
    expect(lines).toEqual(["### Changed so far", '- - button "Save"', expect.stringMatching(/^\+ +- button "Saved" \[ref=e\d+\]$/)]);
    expect(lines[2]).not.toContain(`[ref=${ref("Save")}]`);
  }, 30_000);

  test("a button that removes itself has its line, without the ref", async () => {
    const ref = await open();
    expect(await cmdClick(ctx, ref("Remove me"), true)).toBe(`clicked ${ref("Remove me")} (button "Remove me")\n### Changed so far\n- - button "Remove me"`);
  }, 30_000);

  test("a click that fails gives the error it gives without the flag", async () => {
    const ref = await open();
    await expect(cmdClick(ctx, ref("Disabled"), true)).rejects.toThrow(`ref '${ref("Disabled")}' is disabled`);
  }, 30_000);
});
