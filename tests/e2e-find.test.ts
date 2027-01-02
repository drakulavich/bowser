// find() (src/page-scripts.ts) against document.querySelector on real WebKit.
// Run with: BOWSER_E2E=1 bun test tests/e2e-find.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { find } from "../src/page-scripts.ts";

const runOrSkip = process.env.BOWSER_E2E === "1" && process.platform === "darwin" ? describe : describe.skip;

const PAGE = `<!doctype html><title>find</title>
<div><p>a</p></div><section>s</section><div><p>b</p><span>x</span><p data-hit="nested">c</p></div>
<svg><g></g><g data-hit="svg"></g></svg>
<svg><foreignObject><p data-hit="foreign">f</p></foreignObject></svg><x-card data-hit="custom">d</x-card><button id="go" data-hit="id">go</button>`;

runOrSkip("e2e: find", () => {
  let view: Bun.WebView;
  beforeAll(async () => {
    view = new Bun.WebView({ backend: "webkit", width: 400, height: 300 });
    await view.navigate("data:text/html," + encodeURIComponent(PAGE));
  }, 30_000);
  afterAll(() => view.close());

  /** The data-hit of what find answers, and the selectors querySelector was asked meanwhile. */
  const run = (selector: string) =>
    view.evaluate(`(() => {
      const asked = [];
      document.querySelector = (s) => { asked.push(s); return Document.prototype.querySelector.call(document, s); };
      try { return [${find(selector)}?.dataset.hit ?? null, asked]; } finally { delete document.querySelector; }
    })()`);

  test.each([
    ["html > body:nth-of-type(1) > div:nth-of-type(2) > p:nth-of-type(2)", "nested"],
    ["html > body:nth-of-type(1) > svg:nth-of-type(1) > g:nth-of-type(2)", "svg"],
    // querySelector finds nothing here: it wants foreignObject, and cssPath lowercases the tag.
    ["html > body:nth-of-type(1) > svg:nth-of-type(2) > foreignobject:nth-of-type(1) > p:nth-of-type(1)", "foreign"],
    ["html > body:nth-of-type(1) > x-card:nth-of-type(1)", "custom"],
  ])("walks %s without querySelector", async (selector, hit) => {
    expect(await run(selector)).toEqual([hit, []]);
  });

  test.each([
    ["#go", "id"],
    ["html > body > [data-hit=custom]", "custom"],
    ["html > body:nth-of-type(1) > div:nth-of-type(3)", null],
  ])("leaves %s to querySelector", async (selector, hit) => {
    expect(await run(selector)).toEqual([hit, [selector]]);
  });
});
