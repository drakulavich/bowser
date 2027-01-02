// The one rule for page scripts: anything from the user is embedded via
// JSON.stringify, so a selector or key with quotes cannot break out of the
// string. These pin that for every builder that takes user input.
import { describe, expect, test } from "bun:test";
import {
  fillScript,
  MOVED_PAGE,
  NAV_ARM,
  NAV_COUNT,
  ON_LANDING,
  hoverScript,
  runCodeScript,
  hasOptionScript,
  selectScript,
  setCheckedScript,
  storageDeleteScript,
  storageGetScript,
  storageListScript,
  storageRestoreScript,
  storageSetScript,
  storageScript,
  resolveRefScript,
  SNAPSHOT_SCRIPT,
  waitForScript,
} from "../src/page-scripts.ts";

const nasty = `a"b'c\\d`;
const quoted = JSON.stringify(nasty);

describe("page scripts quote their inputs", () => {
  test("selector builders embed JSON.stringify(selector)", () => {
    for (const s of [hoverScript(nasty), selectScript(nasty, "v"), setCheckedScript(nasty, true), fillScript(nasty, "v")]) {
      expect(s).toContain(`})(${quoted})`);
    }
    expect(selectScript("#s", nasty)).toContain(`const want = ${quoted};`);
    expect(fillScript("#s", nasty)).toContain(`const text = ${quoted};`);
  });

  test("storage builders embed JSON.stringify(key) and wrap in the area's try/catch", () => {
    expect(storageGetScript("localStorage", nasty)).toContain(`localStorage.getItem(${quoted})`);
    expect(storageSetScript("sessionStorage", nasty, nasty)).toContain(`sessionStorage.setItem(${quoted}, ${quoted})`);
    expect(storageDeleteScript("localStorage", nasty)).toContain(`localStorage.removeItem(${quoted})`);
    expect(storageRestoreScript("localStorage", [{ name: nasty, value: "1" }])).toContain(`localStorage.setItem(${quoted}, "1");`);
    expect(storageScript("localStorage", "x")).toBe("(() => { try { x } catch (e) { throw new Error('localStorage: ' + (e && e.message || e)); } })()");
  });

  test("the list builder is the storage dump every list command shares", () => {
    expect(storageListScript("localStorage")).toBe(
      storageScript(
        "localStorage",
        "const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } return o;",
      ),
    );
  });

  // The script runs here in Bun: none of these codes touch the page.
  const runCode = async (code: string): Promise<unknown> => (0, eval)(runCodeScript(code));

  test("run-code evaluates one expression as an expression (spec F18)", async () => {
    expect(await runCode("(() => { return 5 })()")).toEqual({ value: 5 });
    expect(await runCode("1 + 1 // a trailing comment")).toEqual({ value: 2 });
    expect(await runCode("Promise.resolve(3)")).toEqual({ value: 3 });
  });

  test("run-code runs anything else as the body of an async function", async () => {
    expect(await runCode("return 1;")).toEqual({ value: 1 });
    expect(await runCode("await new Promise(r => setTimeout(r, 5)); return 1")).toEqual({ value: 1 });
    expect(await runCode("const a = 2; a * 3")).toEqual({ value: undefined });
    // Unbalanced parens that would read as an expression inside a wrapper
    // stay a body, so the syntax error surfaces.
    await expect(runCode("1), x = (2")).rejects.toThrow(SyntaxError);
  });

  test("run-code answers { fn: true } for a function result, and runs nothing more", async () => {
    expect(await runCode("async page => { return await page.title() }")).toEqual({ fn: true });
    expect(await runCode("() => document.title")).toEqual({ fn: true });
    expect(await runCode("return function () {}")).toEqual({ fn: true });
  });
});

// The walker reads an element's value only through valueOf, which answers ''
// for a password field. A new raw `x.value` read anywhere in SNAPSHOT_SCRIPT
// or in the ref resolve, which names the element the same way, fails here. Not caught: el['value'], Reflect.get, FormData and
// getAttribute('value'); tests/e2e-password.test.ts covers the known paths.
describe("the snapshot walker reads values only through valueOf", () => {
  /** Each `.value` read that is not an assignment, as the line it is on. */
  const valueReads = (script: string): string[] => script.split("\n").flatMap((line) => [...line.matchAll(/\.value\b(?!\s*=(?!=))/g)].map(() => line.trim()));

  const saved = { id: "e1", role: "textbox", name: "Password" };
  for (const [what, script] of [
    ["snapshot", SNAPSHOT_SCRIPT],
    ["ref resolve", resolveRefScript(saved)],
    ["enabled ref resolve", resolveRefScript(saved, { enabled: true })],
  ] as const) {
    test(`the ${what}'s one raw .value read is valueOf's own`, () => {
      const reads = valueReads(script);
      expect(reads).toHaveLength(1);
      expect(reads[0]).toMatch(/^const valueOf = \(el\) => /);
      expect(reads[0]).toContain("isPassword(el)");
    });
  }

  test("the check sees a planted read and ignores assignments", () => {
    const planted = SNAPSHOT_SCRIPT.replace("// ---- the walk ----", "// ---- the walk ----\n  const leak = (el) => el.value;");
    expect(valueReads(planted).sort()).toEqual([...valueReads(SNAPSHOT_SCRIPT), "const leak = (el) => el.value;"].sort());
    expect(valueReads("saved.value = x; a.value == b; el.valueOf; el.getAttribute('value')")).toEqual([
      "saved.value = x; a.value == b; el.valueOf; el.getAttribute('value')",
    ]);
  });
});

// #105. Only the document check runs here: it answers before the script
// touches the DOM, so a plain object stands in for the page's window.
describe("a ref resolves only in the document whose snapshot saved it", () => {
  const ref = { id: "e2", role: "button", name: "OK" };
  const inWindow = (win: object, doc: string | undefined) => new Function("window", `return ${resolveRefScript(ref, { doc })}`)(win);
  const store = (doc?: string) => ({
    [Symbol.for("bowser.aria-refs")]: { refs: new WeakMap(), byRef: new Map(), last: 2, doc },
  });

  test("another document's id is refused", () => {
    expect(inWindow(store("page-b"), "page-a")).toEqual({ gone: true });
  });

  test("a document with no ref store is refused", () => {
    expect(inWindow({}, "page-a")).toEqual({ gone: true });
  });

  test("a state saved without an id is refused", () => {
    expect(inWindow(store("page-a"), undefined)).toEqual({ gone: true });
  });

  test("the same document goes on to the element lookup", () => {
    expect(inWindow(store("page-a"), "page-a")).toBeNull();
  });
});

test("a page left and then restored from the back-forward cache counts its navigations from zero (#368)", () => {
  const navigation = new EventTarget();
  const window = Object.assign(new EventTarget(), { navigation });
  const read = (script: string) => new Function("window", `return ${script}`)(window);
  read(NAV_ARM);
  navigation.dispatchEvent(Object.assign(new Event("navigate"), { destination: { sameDocument: false, url: "https://x/b" } }));
  expect(read(NAV_COUNT)).toBe(1);
  window.dispatchEvent(new Event("pagehide"));
  expect(read(NAV_COUNT)).toBe(0);
});

describe("the script each landing runs (#227, #368)", () => {
  class Media extends EventTarget {
    muted = false;
  }
  const land = (navigation: EventTarget | null, symbol: unknown = Symbol) => {
    const media = new Media();
    const window = Object.assign(new EventTarget(), { navigation });
    const document = Object.assign(new EventTarget(), { querySelectorAll: () => [media] });
    const run = (script: string) => new Function("window", "document", "HTMLMediaElement", "Symbol", `return ${script}`)(window, document, Media, symbol);
    return { media, run };
  };
  const leave = () => Object.assign(new Event("navigate"), { destination: { sameDocument: false, url: "https://x/b" } });

  test("counts a navigation the page's own earlier listener hides from the rest, until an action arms the count anew", () => {
    const navigation = new EventTarget();
    navigation.addEventListener("navigate", (e) => e.stopImmediatePropagation());
    const { run } = land(navigation);
    run(ON_LANDING);
    navigation.dispatchEvent(leave());
    expect(run(MOVED_PAGE)[1]).toBe(1);
    run(NAV_ARM);
    expect(run(MOVED_PAGE)[1]).toBe(0);
  });

  test("mutes the page's media and counts a navigation no action armed for", () => {
    const navigation = new EventTarget();
    const { media, run } = land(navigation);
    run(ON_LANDING);
    expect(media.muted).toBe(true);
    expect(run(MOVED_PAGE)[1]).toBe(0);
    navigation.dispatchEvent(leave());
    expect(run(MOVED_PAGE)[1]).toBe(1);
  });

  test("without a Navigation API the media is muted and the count is unknown, not zero, also once an action armed it", () => {
    const { media, run } = land(null);
    run(ON_LANDING);
    expect(media.muted).toBe(true);
    expect(run(MOVED_PAGE)[1]).toBeUndefined();
    run(NAV_ARM);
    expect(run(MOVED_PAGE)[1]).toBeUndefined();
  });

  test("a page's own Symbol stops the count, not the muting", () => {
    const { media, run } = land(new EventTarget(), 0);
    expect(() => run(ON_LANDING)).toThrow("Symbol.for is not a function");
    expect(media.muted).toBe(true);
    expect(() => run(MOVED_PAGE)).toThrow("Symbol.for is not a function");
  });
});

test("--text-gone does not hold on a document that has no body yet", () => {
  const gone = (document: object) => JSON.parse(new Function("document", "location", `return ${waitForScript("text-gone", nasty)}`)(document, {})).met;
  expect(gone({ body: null })).toBe(false);
  expect(gone({ body: { innerText: `x ${nasty}` } })).toBe(false);
  expect(gone({ body: { innerText: "done" } })).toBe(true);
});

test("an element that is no longer a select counts as having the option, so selectScript fails on it at once", () => {
  const has = (el: object | null) => new Function("document", "window", `return ${hasOptionScript("#a", "v")}`)({ querySelector: () => el }, {});
  expect(has({ options: [{ value: "x", label: "x" }] })).toBe(false);
  expect(has({ options: [{ value: "x", label: "v" }] })).toBe(true);
  expect(has({})).toBe(true);
  expect(has(null)).toBe(true);
});
