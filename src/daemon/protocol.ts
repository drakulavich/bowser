// The daemon protocol, declared once. The client (client.ts), the server
// dispatcher (server.ts) and the test double (tests/helpers/fake-client.ts)
// are all typed from `DaemonOps`, so an op added here without a handler, or
// called with the wrong arguments, fails `bun run typecheck`.
//
// Wire format is unchanged from before this file existed: newline-delimited
// JSON, requests `{ id, op, args }`, responses `{ id, ok, result | error }`.

import { extname } from "node:path";

/** A modifier held for `press`: Bun.WebView's names, which are also
 *  playwright-cli's (ControlOrMeta is resolved before it gets here). */
export type KeyModifier = "Shift" | "Control" | "Alt" | "Meta";

/** A dialog the page opened. Only a prompt has a `defaultValue`. */
export interface DialogState {
  type: "alert" | "confirm" | "prompt";
  message: string;
  defaultValue?: string;
}

/** A dialog as a command reports it. No dialog stays open: each is answered
 *  the moment it opens, with the one-shot answer or else dismissed. The
 *  --json form is this minus `unanswered`. */
export interface DialogReport extends DialogState {
  state: "accepted" | "dismissed";
  /** The text an accepted prompt was answered with. */
  answer?: string;
  /** Dismissed because no one-shot answer was set; the plain output adds a
   *  hint. */
  unanswered?: true;
}

/** What the `state` op returns. */
export interface PageState {
  url: string;
  title: string;
  /** The daemon's persistent profile directory; absent when its store is
   *  ephemeral. `open --persistent` compares it with the one it wants. */
  profile?: string;
  /** The `BOWSER_OP_TIMEOUT_MS` the daemon read at start (0: none). An upgrade
   *  restart gives it to the new daemon; an older daemon leaves it out (#152). */
  budgetMs?: number;
}

/** A ref action refused because the page is not the document `doc` names (#111). */
export type Gone = { gone: true };
export const GONE: Gone = { gone: true };
export const isGone = (x: unknown): x is Gone => (x as Gone | null | undefined)?.gone === true;

interface DaemonOps {
  /** Answers the daemon's bowser version (package.json). Every daemon
   *  through 0.7 answered "pong"; the client refuses both kinds (F2). */
  ping: { args: []; result: string; urgent: true };
  shutdown: { args: []; result: void; urgent: true };
  state: { args: []; result: PageState };
  /** Set the one-shot answer for the next dialog on this page. */
  "dialog-answer": { args: [accept: boolean, text?: string]; result: void };
  navigate: { args: [url: string]; result: void };
  evaluate: { args: [expr: string]; result: unknown };
  /** `evaluate` of a ref's resolve script, after any pending navigation. */
  resolve: { args: [expr: string]; result: unknown };
  click: { args: [selector: string, doc: string, timeoutMs?: number]; result: void | Gone };
  type: { args: [text: string, doc?: string]; result: void | Gone };
  press: { args: [key: string, modifiers?: KeyModifier[]]; result: void };
  hover: { args: [selector: string, doc?: string, timeoutMs?: number]; result: boolean | Gone };
  select: { args: [selector: string, value: string, doc?: string, timeoutMs?: number]; result: boolean | Gone };
  check: { args: [selector: string, doc?: string, timeoutMs?: number]; result: void | Gone };
  /** false: the element is a checked radio, left checked (F20). */
  uncheck: { args: [selector: string, doc?: string, timeoutMs?: number]; result: boolean | Gone };
  /** The daemon writes the image to `path` and returns `{ path }`. A `scale` above
   *  the window's pixel ratio writes nothing and returns `{ dpr }` (#191). With
   *  `fullPage` the viewport has the page's height for the capture alone; a page
   *  WebKit cannot capture in one piece writes nothing and returns `{ tooTall }`.
   *  `fontsLoading` says the 5 s wait for web fonts ran out (#194). */
  screenshot: {
    args: [path: string, scale?: number | null, fullPage?: boolean];
    result: { path: string; fontsLoading?: true } | { dpr: number } | TooTall;
  };
  resize: { args: [width: number, height: number]; result: void };
  back: { args: []; result: void };
  forward: { args: []; result: void };
  reload: { args: []; result: void };
  /** Poll until the URL or the page text contains `value`, or the text no longer does, up to the request's deadline (#114). */
  waitFor: { args: [kind: "url" | "text" | "text-gone", value: string]; result: { met: boolean; url: string; title: string } };
}

/** The page's size, and the tallest capture that fits at its width. */
export type TooTall = { tooTall: { width: number; height: number; dpr: number; fits: number } };

export type Op = keyof DaemonOps;
export type ArgsOf<O extends Op> = DaemonOps[O]["args"];
export type ResultOf<O extends Op> = DaemonOps[O]["result"];

/** Ops that must not queue behind a wedged operation. */
type UrgentOp = { [O in Op]: DaemonOps[O] extends { urgent: true } ? O : never }[Op];

// The runtime mirror of the `urgent: true` markers. `satisfies` makes a
// missing entry a compile error, so an op cannot be
// declared urgent in the type and stay queued at runtime.
const URGENT_OPS = { ping: true, shutdown: true } satisfies Record<UrgentOp, true>;

export const IS_URGENT: ReadonlySet<Op> = new Set<Op>(Object.keys(URGENT_OPS) as UrgentOp[]);

/** `args` may be omitted whenever the empty tuple satisfies the op: `request("state")`,
 *  `request("screenshot")`; an op with a required argument must pass it. */
export type RequestParams<O extends Op> = [] extends ArgsOf<O> ? [op: O, args?: ArgsOf<O>] : [op: O, args: ArgsOf<O>];

/** One request on the wire. `args` is untyped here on purpose: it is what
 *  JSON.parse produced, and server.ts casts it exactly once at dispatch. */
export interface DaemonRequest {
  id: number;
  op: Op;
  args?: unknown[];
  /** The sender prints dialog reports: the reply hands over the queued ones.
   *  Without it they stay queued for a command that prints them. */
  report?: true;
  /** The command the user ran, which a timeout names; its ops are the
   *  command's steps (F21). */
  cmd?: string;
  /** What is left of the command's budget: the daemon times the request with
   *  the smaller of this and its own budget. */
  budgetMs?: number;
  /** The command's whole budget, which a timeout message names. */
  budgetTotalMs?: number;
}

export interface DaemonResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** On a queued op's reply: the dialogs the daemon answered since the last
   *  such reply. Absent when there are none. */
  dialogs?: DialogReport[];
}

/** What a command needs from a daemon: typed requests and a close. The real
 *  DaemonClient implements it; tests implement it with a fake. */
export interface DaemonConnection {
  request<O extends Op>(...params: RequestParams<O>): Promise<ResultOf<O>>;
  /** Every dialog this connection's replies reported, in order. Empty unless
   *  reportDialogs() was called. */
  dialogs(): DialogReport[];
  /** This command prints dialog reports: ask the daemon for them. */
  reportDialogs(): void;
  close(): void;
}

/** The image format a screenshot path asks for by its extension, in any case;
 *  undefined for any other extension or none, as for the dotfile `.jpg` (#197). */
export function screenshotFormat(path: string): "png" | "jpeg" | undefined {
  const ext = extname(path).toLowerCase();
  if (ext === ".png") return "png";
  if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
  return undefined;
}

/** Width and height from a PNG's IHDR, big-endian at bytes 16 and 20. */
export function pngSize(png: Uint8Array): [number, number] {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return [v.getUint32(16), v.getUint32(20)];
}

/** The largest side `Bun.WebView` accepts. Measured on WebKit, Bun 1.4.2:
 *  `resize 16385 100` failed in the daemon with `The value of "width" is out
 *  of range. It must be >= 1 and <= 16384` (F22). */
export const MAX_VIEWPORT_SIDE = 16384;

/** The tallest viewport, in CSS pixels, that WebKit still captures at this
 *  width. WebKit refuses a capture whose pixel buffer reaches 4 GiB (2^30
 *  pixels at 4 bytes each), with rows padded to 32 pixels, and says only
 *  "An unknown error occurred" (#69). Measured on Bun 1.4.2 at pixel ratio
 *  2, one fresh view per probe: at height 16384 the widest capture is 16368
 *  and 16369 fails; at width 16384 the tallest is 16383. No Bun.WebView
 *  option lowers the scale, so a larger viewport cannot be captured. */
export function maxCaptureHeight(width: number, dpr: number): number {
  // An invalid scale factor predicts nothing: no limit, so the capture keeps
  // its own error (a negative one would also never end the loop below).
  if (!Number.isFinite(dpr) || dpr <= 0) return Number.POSITIVE_INFINITY;
  // WebKit rounds CSS dimensions to device pixels before padding each row.
  const rowPixels = Math.ceil(Math.round(width * dpr) / 32) * 32;
  const maxPixelHeight = Math.floor((2 ** 30 - 1) / rowPixels);
  let height = Math.floor(maxPixelHeight / dpr);
  // Keep the suggested CSS height aligned with the same nearest-pixel
  // rounding: floor(maxPixelHeight / dpr) can reject one capturable pixel.
  while (Math.round((height + 1) * dpr) <= maxPixelHeight) height++;
  while (Math.round(height * dpr) > maxPixelHeight) height--;
  return height;
}
