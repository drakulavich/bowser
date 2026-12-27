// Reading the page: the aria snapshot and the screenshot.

import { resolve } from "node:path";
import { str } from "../cli/parser.ts";
import { markdownScript, READ_PAGE, READ_VIEWPORT, SNAPSHOT_SCRIPT } from "../page-scripts.ts";
import { screenshotFormat, type DaemonConnection } from "../daemon/protocol.ts";
import { renderPage, renderTree, type SnapshotResult } from "../snapshot.ts";
import { loadState, saveState } from "../state.ts";
import { dialogsJson, liveSelector, loadRef, modalState, reply, replyPage, withClient, withPageClient, type CommandContext, type Command } from "./context.ts";
import { MAX_VIEWPORT_SIDE } from "./interaction.ts";
import { assertNavigated, normalizeUrl } from "./navigation.ts";
import { opTimeoutMs } from "../budget.ts";
import { UserError } from "../errors.ts";

function checkFilename(filename: string | undefined): void {
  if (filename !== undefined && !filename.trim()) throw new UserError("usage: --filename needs a file name");
}

export async function cmdSnapshot(ctx: CommandContext, opts: { filename?: string; depth?: string } = {}): Promise<string> {
  checkFilename(opts.filename);
  // 0 (the default) means unlimited, as in playwright-cli.
  if (opts.depth !== undefined && !/^\d+$/.test(opts.depth)) {
    throw new UserError(`usage: --depth=N requires a non-negative integer (got '${opts.depth}')`);
  }
  const depth = Number(opts.depth ?? 0);
  return withPageClient(ctx, async (c) => {
    const snap = (await c.request("evaluate", [SNAPSHOT_SCRIPT])) as SnapshotResult;
    await saveState({
      ...(await loadState(ctx.session)),
      name: ctx.session,
      url: snap.url,
      title: snap.title,
      refs: snap.refs,
      doc: snap.doc,
      updatedAt: Date.now(),
    });
    // Dialogs the daemon answered since the last command that printed them
    // (a page timer's, say). Nothing is blocked, so the tree renders too.
    const withDialogs = dialogsJson(c);
    if (opts.filename) {
      // The file always holds the text form, with its Modal state lines, plus
      // the CLI's newline; --json changes only the reply, which has
      // screenshot's shape (F38). Reported by its absolute path: a caller
      // that does not know this process's cwd (an MCP client) could not find
      // it otherwise.
      const abs = resolve(opts.filename);
      await Bun.write(abs, renderPage(snap, depth, modalState(c)) + "\n");
      return reply(ctx, { ok: true, filename: abs, ...withDialogs }, `wrote ${abs}`);
    }
    return ctx.json ? JSON.stringify({ snapshot: renderTree(snap.tree, depth), ...withDialogs }, null, 2) : renderPage(snap, depth, modalState(c));
  });
}

/** The most the page's own Markdown may take before the DOM is converted
 *  instead, at any budget: at budget 0 a source that never answers hung the
 *  session (ET-61, #154). */
const ALTERNATE_MS = 5000;
const SETTLE_MS = 500;

interface MarkdownOptions {
  filename?: string;
  linkText?: boolean;
}

/** `target` is a ref, or a URL, told apart by the `.`, `:` or `/` no ref has. */
export async function cmdMarkdown(ctx: CommandContext, target?: string, opts: MarkdownOptions = {}): Promise<string> {
  checkFilename(opts.filename);
  if (target !== undefined && /[.:/]/.test(target)) return markdownOfUrl(ctx, normalizeUrl(target), opts);
  const saved = target === undefined ? undefined : await loadRef(ctx.session, target);
  return withPageClient(ctx, async (c) => {
    const selector = saved && (await liveSelector(c, saved.target, { doc: saved.doc, scroll: false }));
    return replyMarkdown(ctx, c, await readMarkdown(c, opts, sourceMs(deadline()), selector), opts, target);
  });
}

/** Read a URL in a browser that lives only for this command, so no session is left open. */
async function markdownOfUrl(ctx: CommandContext, url: string, opts: MarkdownOptions): Promise<string> {
  if (ctx.session !== "default") {
    const s = `bowser -s=${ctx.session}`;
    throw new UserError(`usage: markdown <url> uses no session; to read it in '${ctx.session}', run '${s} goto <url>', then '${s} markdown'`);
  }
  // Opening the page and every read of it share the command's one budget.
  const end = deadline();
  const connect = ctx.connect ?? (async () => (await import("../daemon/own-browser.ts")).openOwnBrowser(ctx.command));
  return withPageClient({ ...ctx, connect, notices: undefined }, async (c) => {
    await c.request("navigate", [url]);
    assertNavigated(url, (await c.request("state")).url);
    let page = await readMarkdown(c, opts, sourceMs(end));
    // Empty at `load`: the page renders later, piece by piece, and nobody can ask
    // again, so read on until its text stops changing.
    const until = Date.now() + sourceMs(end);
    let settled = page.markdown !== "";
    while (!settled && Date.now() < until) {
      await Bun.sleep(Math.min(SETTLE_MS, until - Date.now()));
      const next = await readMarkdown(c, opts, sourceMs(end));
      settled = next.markdown !== "" && next.markdown === page.markdown;
      page = next;
    }
    return replyMarkdown(ctx, c, page, opts);
  });
}

/** When the command's budget ends; no budget never does. */
function deadline(): number {
  return Date.now() + (opTimeoutMs() || Infinity);
}

/** Half of the time left, so the page itself can still be read after it. */
function sourceMs(end: number): number {
  return Math.max(1, Math.min(ALTERNATE_MS, Math.floor((end - Date.now()) / 2)));
}

interface MarkdownPage {
  markdown: string;
  source: string;
  url: string;
  title: string;
  failed?: boolean;
}

async function readMarkdown(c: DaemonConnection, opts: MarkdownOptions, ms: number, selector?: string): Promise<MarkdownPage> {
  const page = (await c.request("evaluate", [markdownScript(selector, ms, opts.linkText)])) as MarkdownPage;
  if (page.failed) throw new Error(`markdown: the transcript of ${page.url} did not load within ${ms}ms`);
  return page;
}

async function replyMarkdown(ctx: CommandContext, c: DaemonConnection, page: MarkdownPage, opts: MarkdownOptions, ref?: string): Promise<string> {
  const { markdown, source, url, title } = page;
  const empty = `markdown: ${ref === undefined ? "the page" : `ref '${ref}'`} has no text (${JSON.stringify(title)}, ${url})`;
  if (opts.filename) {
    const abs = resolve(opts.filename);
    await Bun.write(abs, markdown + "\n");
    return replyPage(ctx, c, { ok: true, filename: abs, source, url, title }, markdown ? `wrote ${abs}` : `${empty}\nwrote ${abs}`);
  }
  return replyPage(ctx, c, { markdown, source, url, title }, markdown || empty);
}

/** Find a non-colliding path: returns `base` if free, else base-1, base-2, …
 *  (suffix inserted before the extension). `exists` is injected for testing.
 *  Best-effort: there is a small check-then-write window, acceptable for a
 *  single-user CLI. */
export async function nextAvailablePath(base: string, exists: (p: string) => Promise<boolean>): Promise<string> {
  if (!(await exists(base))) return base;
  const slash = base.lastIndexOf("/");
  const dot = base.lastIndexOf(".");
  // Only treat as an extension when the dot is inside the basename and not its
  // first char (so "shot.png" -> "shot"+".png", but "/tmp/.foo" stays whole).
  const hasExt = dot > slash + 1;
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : "";
  for (let i = 1; ; i++) {
    const cand = `${stem}-${i}${ext}`;
    if (!(await exists(cand))) return cand;
  }
}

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

/** The error to show instead of a failed capture's, when the viewport is
 *  past WebKit's capture limit; undefined when it is not, or when the page
 *  does not answer. */
async function tooLargeToCapture(c: DaemonConnection): Promise<UserError | undefined> {
  try {
    const [width, height, dpr] = (await c.request("evaluate", [READ_VIEWPORT])) as [number, number, number];
    const maxHeight = maxCaptureHeight(width, dpr);
    if (height <= maxHeight) return undefined;
    return new UserError(
      `screenshot: WebKit cannot capture a ${width}x${height} viewport at pixel ratio ${dpr} (its pixels would fill 4 GiB); ` +
        `run 'bowser resize ${width} ${maxHeight}' or smaller`,
    );
  } catch {
    return undefined;
  }
}

/** The page's height and the pixel ratio, or a UserError when WebKit cannot capture the page in one piece. */
async function readFullPage(c: DaemonConnection): Promise<{ height: number; dpr: number }> {
  const [width, height, dpr] = (await c.request("evaluate", [READ_PAGE])) as [number, number, number];
  const fits = Math.min(MAX_VIEWPORT_SIDE, maxCaptureHeight(width, dpr));
  if (height > fits) {
    const why = height > MAX_VIEWPORT_SIDE ? `a side is at most ${MAX_VIEWPORT_SIDE}` : "its pixels would fill 4 GiB";
    throw new UserError(
      `screenshot: WebKit cannot capture a ${width}x${height} page at pixel ratio ${dpr} (${why}); ` +
        `run 'bowser resize ${width} ${fits}' or smaller, then 'bowser screenshot' without --full-page`,
    );
  }
  return { height, dpr };
}

/** --scale as a number, or a UserError: a decimal, finite and above 0. */
function parseScale(raw: string): number {
  const n = Number(raw);
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(n) || n <= 0) {
    throw new UserError(`screenshot: --scale must be a number above 0, got '${raw}'`);
  }
  return n;
}

export async function cmdScreenshot(ctx: CommandContext, opts: { filename?: string; scale?: string; fullPage?: boolean } = {}): Promise<string> {
  checkFilename(opts.filename);
  const scale = opts.scale === undefined ? undefined : parseScale(opts.scale);
  if (opts.filename !== undefined && screenshotFormat(opts.filename) === undefined) {
    throw new UserError(`screenshot: --filename must end in .png, .jpg or .jpeg, got '${opts.filename}'`);
  }
  // The default name auto-increments so repeated screenshots
  // don't clobber each other; an explicit --filename writes exactly there.
  const filename = opts.filename ?? (await nextAvailablePath(`screenshot-${ctx.session}.png`, (p) => Bun.file(p).exists()));
  // Resolve against the CLI's cwd and let the daemon write the file. The daemon
  // runs with a different cwd, and its PNG payload (~140 KB base64) must not be
  // shipped back over the socket — so we hand it an absolute target path.
  const abs = resolve(process.cwd(), filename);
  return withClient(ctx, async (c) => {
    const page = opts.fullPage ? await readFullPage(c) : undefined;
    let res;
    try {
      res = await c.request("screenshot", page ? [abs, scale ?? page.dpr, page.height] : scale === undefined ? [abs] : [abs, scale]);
    } catch (err) {
      throw (await tooLargeToCapture(c)) ?? err;
    }
    if ("dpr" in res) {
      throw new UserError(`screenshot: --scale=${scale} needs a display at pixel ratio ${scale} or more; this one is ${res.dpr}`);
    }
    const { width, height } = await Bun.file(abs).image().metadata();
    // The absolute path, for the same reason as snapshot --filename.
    const fontsLoading = res.fontsLoading === true;
    return reply(
      ctx,
      { ok: true, filename: abs, width, height, ...(fontsLoading && { fontsLoading }) },
      `wrote ${abs} (${width}×${height})${fontsLoading ? "; fonts still loading" : ""}`,
    );
  });
}

export const COMMANDS: Command[] = [
  {
    name: "snapshot",
    summary: "Capture an aria-tree YAML snapshot of the page (refs for interaction)",
    positional: [],
    flags: [
      { name: "filename", kind: "string" },
      { name: "depth", kind: "string" },
    ],
    run: (ctx, a) =>
      cmdSnapshot(ctx, {
        filename: str(a.flags, "filename"),
        depth: str(a.flags, "depth"),
      }),
  },
  {
    name: "markdown",
    summary: "Print the page, one ref's element, or a URL given in its place (opened for this command alone, no session needed) as Markdown to read it",
    positional: [{ name: "ref", required: false }],
    flags: [
      { name: "filename", kind: "string" },
      { name: "link-text", kind: "boolean" },
    ],
    run: (ctx, a) => cmdMarkdown(ctx, a.positional[0], { filename: str(a.flags, "filename"), linkText: Boolean(a.flags["link-text"]) }),
  },
  {
    name: "screenshot",
    summary: "Save a PNG or JPEG screenshot of the viewport, or of the whole page with --full-page",
    positional: [],
    flags: [
      { name: "filename", kind: "string" },
      { name: "scale", kind: "string" },
      { name: "full-page", kind: "boolean" },
    ],
    run: (ctx, a) => cmdScreenshot(ctx, { filename: str(a.flags, "filename"), scale: str(a.flags, "scale"), fullPage: Boolean(a.flags["full-page"]) }),
  },
];
