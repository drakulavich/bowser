// The snapshot's names from <label>, on real WebKit, without reading el.labels:
// WebKit searches the whole tree on each read.
// Run with: BOWSER_E2E=1 bun test tests/e2e-labels.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { SNAPSHOT_SCRIPT } from "../src/page-scripts.ts";

const runOrSkip = process.env.BOWSER_E2E === "1" && process.platform === "darwin" ? describe : describe.skip;

const PAGE = `<!doctype html><title>labels</title>
<label for="a">For</label><input id="a">
<label>Wrapped <input></label>
<label for="c">First</label><label for="c">Second</label><input id="c">
<label for="d" hidden>Hidden</label><input id="d">
<label for="e">Pick</label><select id="e"><option>1</option></select>
<label for="f">Press</label><button id="f">own text</button>
<script>
  window.reads = 0;
  for (const C of [HTMLInputElement, HTMLSelectElement, HTMLButtonElement]) {
    const { get } = Object.getOwnPropertyDescriptor(C.prototype, "labels");
    Object.defineProperty(C.prototype, "labels", { get() { window.reads++; return get.call(this); } });
  }
</script>`;

runOrSkip("e2e: names from labels", () => {
  let view: Bun.WebView;
  beforeAll(async () => {
    view = new Bun.WebView({ backend: "webkit", width: 800, height: 600 });
    await view.navigate("data:text/html," + encodeURIComponent(PAGE));
  }, 30_000);
  afterAll(() => view.close());

  test("for=, wrapping, several, and hidden labels name their control", async () => {
    const { refs } = await view.evaluate<{ refs: { role: string; name: string }[] }>(SNAPSHOT_SCRIPT);
    expect(refs.filter((r) => r.role !== "generic").map((r) => `${r.role} ${r.name}`)).toEqual([
      "textbox For",
      "textbox Wrapped",
      "textbox First Second",
      "textbox Hidden",
      "combobox Pick",
      "button Press",
    ]);
    expect(await view.evaluate<number>("window.reads")).toBe(0);
  });
});
