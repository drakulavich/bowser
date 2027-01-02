// refOf against a fake daemon: which element a getByRole locator names.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../src/cli.ts";
import { refOf } from "../src/commands/locator.ts";
import { UserError } from "../src/errors.ts";
import type { AriaNode } from "../src/snapshot.ts";
import { loadState, saveState } from "../src/state.ts";
import { fakeClient } from "./helpers/fake-client.ts";

const node = (role: string, name: string, ref: string, children: AriaNode[] = []): AriaNode => ({ role, name, ref, children });
const TREE = [
  node("main", "", "e1", [
    node("button", "Save", "e2"),
    node("button", "Save draft", "e3"),
    node("link", "It's 5 o'clock", "e4"),
    node("heading", "Save", "e5"),
  ]),
];

describe("refOf (#382)", () => {
  let home: string;
  let origHome: string | undefined;
  beforeAll(async () => {
    origHome = process.env.HOME;
    home = await mkdtemp(join(tmpdir(), "bowser-locator-"));
    process.env.HOME = home;
    await saveState({ name: "s", url: "https://x/", title: "X", refs: [], updatedAt: 0 });
  });
  afterAll(async () => {
    process.env.HOME = origHome;
    await rm(home, { recursive: true, force: true });
  });

  const refs = [{ id: "e2", role: "button", name: "Save", tag: "button" }];
  const resolve = (target: string, tree: AriaNode[] = TREE, session = "s") => {
    const c = fakeClient({ evaluate: () => ({ url: "https://x/", title: "X", tree, refs, doc: "d9" }) });
    return refOf({ session, json: false, connect: async () => c }, target);
  };

  test.each([
    ["getByRole('button', { name: 'Save', exact: true })", "e2"],
    [`getByRole("button", { exact: true, name: "Save" })`, "e2"],
    ["getByRole('button', {name:'DRAFT'})", "e3"],
    ["getByRole('button', { name: '  save\n draft ', exact: false, })", "e3"],
    [String.raw`getByRole('link', { name: 'It\'s 5' })`, "e4"],
    ["getByRole('heading')", "e5"],
  ])("%s is %s", async (target, ref) => {
    expect(await resolve(target)).toBe(ref);
  });

  test("the snapshot it took is the session's, so the ref resolves", async () => {
    await resolve("getByRole('heading')");
    expect(await loadState("s")).toMatchObject({ refs, doc: "d9" });
  });

  test("a part of a name that two share names both", async () => {
    await expect(resolve("getByRole('button', { name: 'save' })")).rejects.toThrow(
      new UserError(`getByRole('button', { name: 'save' }) matches 2 elements; use one's ref:\n  e2 (button "Save")\n  e3 (button "Save draft")`),
    );
  });

  test("exact is the whole name in its own case", async () => {
    await expect(resolve("getByRole('button', { name: 'save', exact: true })")).rejects.toThrow(`no button named exactly "save" on the page`);
  });

  test("a long list stops at 20", async () => {
    const links = Array.from({ length: 23 }, (_, i) => node("link", `L${i}`, `e${i}`));
    const message = await resolve("getByRole('link')", links).catch((e: Error) => e.message);
    expect(message.split("\n").slice(-2)).toEqual(['  e19 (link "L19")', "  and 3 more"]);
  });

  test.each([
    "getByRole()",
    "getByRole('')",
    "getByRole('button', { name: /save/i })",
    "getByRole('button', { name: 'Save', level: 1 })",
    "getByRole('button', { name: 'Save' exact: true })",
    "getByRole('button').first()",
  ])("%s is refused, not read as less than it says", async (target) => {
    await expect(resolve(target)).rejects.toThrow(
      new UserError(`usage: a locator is getByRole('<role>', { name: '<name>', exact: true }), both options optional; got ${target}`),
    );
  });

  test("a session with no page opens no browser", async () => {
    await expect(resolve("getByRole('button')", TREE, "never")).rejects.toThrow("no open page. Run 'bowser open <url>' first.");
  });

  test.each([
    [["hi", "--stdin"], "usage: bowser fill <ref> <text> or bowser fill <ref> --stdin (not both)"],
    [[], "usage: bowser fill <ref> <text> or bowser fill <ref> --stdin"],
  ])("fill with the arguments %p is refused before the page is looked at", async (rest, message) => {
    const c = fakeClient();
    await expect(run(["-s=s", "fill", "getByRole('textbox')", ...rest], { connect: async () => c })).rejects.toThrow(new UserError(message));
    expect(c.calls).toEqual([]);
  });

  test("a ref passes as it is, with no request", async () => {
    expect(await refOf({ session: "s", json: false, connect: () => Promise.reject(new Error("asked")) }, "e7")).toBe("e7");
  });
});
