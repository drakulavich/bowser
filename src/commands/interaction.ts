// Acting on the page: click, fill, type, press, hover, select, check,
// uncheck, resize. Ref-taking commands find their target with loadRef, check
// its kind, then act on the liveSelector the page returns for it.

import { fillScript, opensColorPicker, type FillOutcome } from "../page-scripts.ts";
import type { KeyModifier } from "../daemon/protocol.ts";
import type { Ref } from "../state.ts";
import type { FlagSpec } from "../cli/parser.ts";
import {
  acted,
  goneError,
  liveSelector,
  loadRef,
  readStdin,
  reply,
  replyPage,
  syncState,
  withClient,
  withPageClient,
  type CommandContext,
  type Command,
} from "./context.ts";
import { withAction } from "./action-diff.ts";
import { UserError } from "../errors.ts";
import { refOf } from "./locator.ts";

// Snapshots give refs to non-interactive nodes too (listitems, paragraphs), so
// check/uncheck/select/fill refuse a ref that cannot take the action, from the
// saved ref alone: no daemon request, no side effect. Spec §5.
const CHECKABLE = ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"];
const FILLABLE = ["textbox", "searchbox", "spinbutton", "combobox"];
const KINDS = {
  check: { what: "a checkbox or radio button", ok: (r: Ref) => CHECKABLE.includes(r.role) },
  select: { what: "a <select> element", ok: (r: Ref) => r.tag === "select" },
  fill: {
    what: "an <input>, <textarea> or contenteditable element",
    ok: (r: Ref) => r.editable === true || (["input", "textarea"].includes(r.tag) && FILLABLE.includes(r.role)),
  },
};

const element = (r: Ref) => ({ role: r.role, name: r.name });

function requireKind(kind: keyof typeof KINDS, ref: string, target: Ref): void {
  const k = KINDS[kind];
  if (!k.ok(target)) throw new UserError(`ref '${ref}' is not ${k.what} (${target.role})`);
}

function snapshotDoc(ctx: CommandContext, ref: string, doc: string | undefined): string {
  if (doc === undefined) throw new UserError(`ref '${ref}' not found in last snapshot of session '${ctx.session}'. Run 'bowser snapshot' to refresh.`);
  return doc;
}

export async function cmdClick(ctx: CommandContext, ref: string, diff?: boolean): Promise<string> {
  const { prev, target, doc: saved } = await loadRef(ctx.session, ref);
  const doc = snapshotDoc(ctx, ref, saved);
  return withAction(ctx, diff, async (c) => {
    acted(ref, await c.request("click", [await liveSelector(c, target, { enabled: true, doc, hit: true }), doc]));
    const after = async () => {
      const state = await c.request("state");
      await syncState(prev, state);
      return { url: state.url };
    };
    return [{ ok: true, ref, element: element(target) }, `clicked ${ref} (${target.role} "${target.name}")`, after];
  });
}

const FILL_USAGE = "usage: bowser fill <ref> <text> or bowser fill <ref> --stdin";

/** `op read` and `echo` end their output with one line ending; nothing else
 *  in piped text is ours to change. */
function withoutFinalNewline(s: string): string {
  if (s.endsWith("\r\n")) return s.slice(0, -2);
  if (s.endsWith("\n")) return s.slice(0, -1);
  return s;
}

/** Runs `fn`, the request that is given the entered text, and if it throws
 *  an error whose message contains `text` or one of its lines (the browser may
 *  quote its input, and `type` sends a contenteditable one line at a time),
 *  replaces the message so the text never reaches stderr or an MCP result.
 *  The same error object is rethrown, so its class stays, and
 *  `withPageClient` still hangs the dialogs on it. Its stack is reset
 *  because it repeats the message. Only that request is wrapped: bowser's own
 *  messages never contain the text, and a short text such as "x" would
 *  otherwise match one and replace a user error's message. */
async function withholdingText<T>(command: string, text: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!text.split(/\r?\n/).some((line) => line !== "" && message.includes(line))) throw err;
    const withheld = `${command}: the browser's error message was withheld because it contained the entered text`;
    if (!(err instanceof Error)) throw new Error(withheld);
    err.message = withheld;
    err.stack = `${err.name}: ${withheld}`;
    throw err;
  }
}

const FILL_OUTCOMES: readonly FillOutcome[] = ["type", "set", "disabled", "readonly", "nan", "rejected", "gone"];

/** fillScript's answer. Anything else (the element vanished, a page that
 *  overrode a builtin) reads as "type", what fill did before it asked. */
function readFillAnswer(found: unknown): { outcome: FillOutcome; type: string } {
  const a = found as { outcome?: unknown; type?: unknown } | null | undefined;
  const outcome = FILL_OUTCOMES.find((o) => o === a?.outcome) ?? "type";
  return { outcome, type: typeof a?.type === "string" ? a.type : "" };
}

/** With `stdin`, the text comes from standard input so a secret never
 *  reaches argv. The text is echoed only by `diff`, as the field's new line. */
export async function cmdFill(ctx: CommandContext, ref: string, text: string | undefined, opts: { stdin?: boolean; diff?: boolean } = {}): Promise<string> {
  if (opts.stdin && opts.diff) throw new UserError("usage: fill --stdin takes no --diff, which would print the text");
  if (opts.stdin && text !== undefined) throw new UserError(`${FILL_USAGE} (not both)`);
  if (!opts.stdin && text === undefined) throw new UserError(FILL_USAGE);
  const value = opts.stdin ? withoutFinalNewline(await (ctx.readStdin ?? readStdin)()) : text!;
  ref = await refOf(ctx, ref);
  const { target, doc: saved } = await loadRef(ctx.session, ref);
  requireKind("fill", ref, target);
  const doc = snapshotDoc(ctx, ref, saved);
  return withAction(ctx, opts.diff, async (c) => {
    const selector = await liveSelector(c, target, { doc, hit: true });
    const picker = (await c.request("evaluate", [opensColorPicker(selector)])) === true;
    acted(ref, picker ? await c.request("hover", [selector, doc]) : await c.request("click", [selector, doc]));
    const found = await withholdingText("fill", value, () => c.request("evaluate", [fillScript(selector, value, doc)]));
    const { outcome, type } = readFillAnswer(found);
    if (outcome === "gone") throw goneError(ref);
    if (outcome === "disabled" || outcome === "readonly") throw new UserError(`ref '${ref}' is not an editable element (${outcome})`);
    if (outcome === "nan") throw new UserError(`ref '${ref}' needs a number (input[type=number])`);
    if (outcome === "rejected") throw new UserError(`ref '${ref}' did not accept the value for input[type=${type}]`);
    if (outcome !== "set") acted(ref, await withholdingText("fill", value, () => c.request("type", [value, doc])));
    return [{ ok: true, ref, element: element(target) }, `filled ${ref} (${target.role} "${target.name}")`];
  });
}

/** Answers with the length in code points, never the text: it may be a secret. */
export async function cmdType(ctx: CommandContext, text: string): Promise<string> {
  return withPageClient(ctx, async (c) => {
    await withholdingText("type", text, () => c.request("type", [text]));
    const length = [...text].length;
    return replyPage(ctx, c, { ok: true, length }, `typed ${length} character${length === 1 ? "" : "s"}`);
  });
}

/** The named keys Bun.WebView can press (Bun 1.4.2); any other key must be
 *  one character. */
const NAMED_KEYS = [
  "Enter",
  "Tab",
  "Space",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
];
/** playwright-cli's modifier names, case and all. bowser runs on macOS
 *  only, so ControlOrMeta is Meta. */
const MODIFIERS: Record<string, KeyModifier> = {
  Shift: "Shift",
  Control: "Control",
  Alt: "Alt",
  Meta: "Meta",
  ControlOrMeta: "Meta",
};

/** Splits playwright-cli's `Modifier+…+Key` (#55). The key is the last word,
 *  so `Shift++` is Shift with `+`. */
function parseKey(input: string): { key: string; modifiers: KeyModifier[] } {
  const parts = input.split("+");
  // A trailing "+" key splits into two empty words: `+` gives ["", ""].
  if (parts.length > 1 && parts.at(-1) === "" && parts.at(-2) === "") parts.splice(-2, 2, "+");
  const key = parts.pop()!;
  const modifiers: KeyModifier[] = [];
  for (const word of parts) {
    const m = MODIFIERS[word];
    if (!m) {
      throw new UserError(`usage: bowser press: unknown modifier '${word}' in '${input}'; use Shift, Control, Alt, Meta or ControlOrMeta`);
    }
    if (modifiers.includes(m)) throw new UserError(`usage: bowser press: modifier '${word}' repeated in '${input}'`);
    modifiers.push(m);
  }
  if ([...key].length !== 1 && !NAMED_KEYS.includes(key)) {
    throw new UserError(
      `usage: bowser press: WebKit cannot press '${key}'; use one character or ${NAMED_KEYS.slice(0, -1).join(", ")} or ${NAMED_KEYS.at(-1)}`,
    );
  }
  return { key, modifiers };
}

export async function cmdPress(ctx: CommandContext, input: string, diff?: boolean): Promise<string> {
  if (!input) throw new UserError("usage: bowser press <key>");
  const { key, modifiers } = parseKey(input);
  return withAction(ctx, diff, async (c) => {
    await c.request("press", modifiers.length ? [key, modifiers] : [key]);
    return [{ ok: true, key: input }, `pressed ${input}`];
  });
}

export async function cmdHover(ctx: CommandContext, ref: string): Promise<string> {
  const { target, doc } = await loadRef(ctx.session, ref);
  return withPageClient(ctx, async (c) => {
    const changed = acted(ref, await c.request("hover", [await liveSelector(c, target, { doc, hit: true }), doc]));
    const text = changed ? `hovered ${ref}` : `hovered ${ref}; the page did not change within 200 ms (bowser cannot trigger CSS :hover)`;
    return replyPage(ctx, c, { ok: true, ref, element: element(target), changed }, text);
  });
}

export async function cmdSelect(ctx: CommandContext, ref: string, value: string, diff?: boolean): Promise<string> {
  const { target, doc } = await loadRef(ctx.session, ref);
  requireKind("select", ref, target);
  return withAction(ctx, diff, async (c) => {
    const found = acted(ref, await c.request("select", [await liveSelector(c, target, { enabled: true, doc, hit: "label" }), value, doc]));
    if (!found) throw new UserError(`ref '${ref}' has no option ${JSON.stringify(value)}`);
    return [{ ok: true, ref, element: element(target), value }, `selected ${ref} -> "${value}"`];
  });
}

export async function cmdCheck(ctx: CommandContext, ref: string, diff?: boolean): Promise<string> {
  const { target, doc } = await loadRef(ctx.session, ref);
  requireKind("check", ref, target);
  return withAction(ctx, diff, async (c) => {
    acted(ref, await c.request("check", [await liveSelector(c, target, { enabled: true, doc, hit: "label" }), doc]));
    return [{ ok: true, ref, element: element(target) }, `checked ${ref}`];
  });
}

export async function cmdUncheck(ctx: CommandContext, ref: string, diff?: boolean): Promise<string> {
  const { target, doc } = await loadRef(ctx.session, ref);
  requireKind("check", ref, target);
  return withAction(ctx, diff, async (c) => {
    const done = acted(ref, await c.request("uncheck", [await liveSelector(c, target, { enabled: true, doc, hit: "label" }), doc]));
    if (done === false) throw new UserError(`ref '${ref}' is a radio button; select another option in its group to uncheck it`);
    return [{ ok: true, ref, element: element(target) }, `unchecked ${ref}`];
  });
}

/** The largest side `Bun.WebView` accepts. Measured on WebKit, Bun 1.4.2:
 *  `resize 16385 100` failed in the daemon with `The value of "width" is out
 *  of range. It must be >= 1 and <= 16384` (F22). */
const MAX_VIEWPORT_SIDE = 16384;

export async function cmdResize(ctx: CommandContext, widthArg: string, heightArg: string): Promise<string> {
  const width = Number(widthArg);
  const height = Number(heightArg);
  // Number("") is 0, so an empty argument fails the lower bound.
  const side = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_VIEWPORT_SIDE;
  if (!side(width) || !side(height)) {
    throw new UserError(`usage: bowser resize <width> <height> (each 1 to ${MAX_VIEWPORT_SIDE})`);
  }
  return withClient(ctx, async (c) => {
    await c.request("resize", [width, height]);
    return reply(ctx, { ok: true, width, height }, `resized ${width}x${height}`);
  });
}

const DIFF: FlagSpec = { name: "diff", kind: "boolean" };

export const COMMANDS: Command[] = [
  {
    name: "click",
    summary: "Click the element with the given ref or getByRole locator",
    positional: [{ name: "ref", required: true }],
    flags: [DIFF],
    run: async (ctx, a) => cmdClick(ctx, await refOf(ctx, a.positional[0] ?? ""), a.flags.diff === true),
  },
  {
    name: "fill",
    summary: "Fill the element with the given ref or getByRole locator with text, or with piped stdin under --stdin",
    mcpSummary: "Fill the element with the given ref or getByRole locator with text",
    positional: [
      { name: "ref", required: true },
      { name: "text", required: false, mcpRequired: true },
    ],
    // Not over MCP: the text is already a JSON string there, and the server's
    // own stdin is the JSON-RPC stream.
    flags: [{ name: "stdin", kind: "boolean", mcp: false }, DIFF],
    run: async (ctx, a) => cmdFill(ctx, a.positional[0] ?? "", a.positional[1], { stdin: a.flags.stdin === true, diff: a.flags.diff === true }),
  },
  {
    name: "type",
    summary: "Type text into the focused element",
    positional: [{ name: "text", required: true }],
    flags: [],
    run: (ctx, a) => cmdType(ctx, a.positional[0] ?? ""),
  },
  {
    name: "press",
    summary: "Press a key or a combination (e.g. Enter, Tab, Shift+Tab, Meta+a)",
    positional: [{ name: "key", required: true }],
    flags: [DIFF],
    run: (ctx, a) => cmdPress(ctx, a.positional[0] ?? "", a.flags.diff === true),
  },
  {
    name: "hover",
    summary: "Hover over the element with the given ref or getByRole locator",
    positional: [{ name: "ref", required: true }],
    flags: [],
    run: async (ctx, a) => cmdHover(ctx, await refOf(ctx, a.positional[0] ?? "")),
  },
  {
    name: "select",
    summary: "Select the option with the given value or label in the element with the given ref or getByRole locator",
    positional: [
      { name: "ref", required: true },
      { name: "value", required: true },
    ],
    flags: [DIFF],
    run: async (ctx, a) => cmdSelect(ctx, await refOf(ctx, a.positional[0] ?? ""), a.positional[1] ?? "", a.flags.diff === true),
  },
  {
    name: "check",
    summary: "Check the checkbox/radio with the given ref or getByRole locator",
    positional: [{ name: "ref", required: true }],
    flags: [DIFF],
    run: async (ctx, a) => cmdCheck(ctx, await refOf(ctx, a.positional[0] ?? ""), a.flags.diff === true),
  },
  {
    name: "uncheck",
    summary: "Uncheck the checkbox with the given ref or getByRole locator",
    positional: [{ name: "ref", required: true }],
    flags: [DIFF],
    run: async (ctx, a) => cmdUncheck(ctx, await refOf(ctx, a.positional[0] ?? ""), a.flags.diff === true),
  },
  {
    name: "resize",
    summary: "Set the viewport size in pixels",
    positional: [
      { name: "width", required: true },
      { name: "height", required: true },
    ],
    flags: [],
    run: (ctx, a) => cmdResize(ctx, a.positional[0] ?? "", a.positional[1] ?? ""),
  },
];
