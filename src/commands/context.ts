// What every command shares: the context the CLI builds, the daemon
// connection with its close, the empty session state, and ref lookup.

import type { FlagSpec } from "../cli/parser.ts";
import { BrowserExited, browserExited, connectOrSpawn, NoDaemon, OlderDaemon, type ConnectOptions } from "../daemon/client.ts";
import { isGone, type DaemonConnection, type DialogReport, type Gone, type PageState } from "../daemon/protocol.ts";
import { resolveRefScript, SNAPSHOT_SCRIPT } from "../page-scripts.ts";
import type { Clock } from "../serialize.ts";
import type { SnapshotResult } from "../snapshot.ts";
import { loadState, resolveRef, saveState, statePath, type Ref, type SessionState } from "../state.ts";
import { markDelivered, otherHolder, readNotice } from "./restart-lock.ts";
import { UserError } from "../errors.ts";

export interface CommandContext {
  session: string;
  json: boolean;
  /** The command being run; the daemon's timeout message names it (F21). */
  command?: string;
  // Injected in tests.
  connect?: (session: string, opts?: ConnectOptions) => Promise<DaemonConnection>;
  /** All of standard input, for `fill --stdin`. Defaults to `readStdin`;
   *  tests inject a fake. `bowser mcp` never reaches it: the flag is not in
   *  its schema and toArgv puts every client value after `--`. */
  readStdin?: () => Promise<string>;
  /** Set when this command navigates, with the profile it requires: a restart it
   *  triggers skips reloading the old page, unless that profile is refused (ET-37). */
  navigates?: { profile?: string };
  notices?: string[];
  /** One per notice: the surface calls it once the notice is out. */
  acks?: (() => void)[];
  /** Set by `bowser mcp`: its start time, and per session the mtime of the last notice it printed (#261). */
  restarts?: { since: number; seen: Map<string, number> };
  /** The real clock unless a test fakes it. */
  clock?: Clock;
  // Injected by `run`: restart.ts imports navigation.ts, which imports this module.
  restart?: (ctx: CommandContext, err: OlderDaemon | BrowserExited) => Promise<boolean>;
}

interface Positional {
  name: string;
  required: boolean;
  /** Required in the MCP tool schema even though optional on the CLI: fill's
   *  <text>, which the CLI can replace with --stdin and MCP cannot. */
  mcpRequired?: true;
}
interface CommandArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export interface Command {
  name: string;
  /** One line, imperative, no trailing period. Feeds `--help` and the MCP tool description. */
  summary: string;
  positional: Positional[];
  flags: FlagSpec[];
  /** The MCP tool description, when `summary` names something MCP does not
   *  offer (a flag marked `mcp: false`). Same rules as `summary`. */
  mcpSummary?: string;
  /** Omit from `bowser mcp`. */
  mcp?: false;
  run(ctx: CommandContext, args: CommandArgs): Promise<string>;
}

/** All of standard input as UTF-8. A terminal is refused rather than read:
 *  reading it would block until the user typed an end-of-file. */
export async function readStdin(stdin: { isTTY?: boolean } = process.stdin, read: () => Promise<string> = () => Bun.stdin.text()): Promise<string> {
  if (stdin.isTTY) {
    throw new UserError("usage: --stdin reads piped input, not a terminal: op read op://vault/item/password | bowser fill e4 --stdin");
  }
  return read();
}

export function connector(ctx: CommandContext): (session: string, opts?: ConnectOptions) => Promise<DaemonConnection> {
  const connect = ctx.connect ?? connectOrSpawn;
  return ctx.clock ? (session, opts) => connect(session, { ...opts, clock: ctx.clock }) : connect;
}

export async function withClient<T>(ctx: CommandContext, fn: (c: DaemonConnection) => Promise<T>, opts: ConnectOptions = {}): Promise<T> {
  const connect = (o: ConnectOptions) => connector(ctx)(ctx.session, ctx.command ? { ...o, command: ctx.command } : o);
  let client: DaemonConnection;
  let restarted = false;
  let waited = false;
  try {
    client = await connect(opts);
  } catch (err) {
    if (!(err instanceof OlderDaemon || err instanceof BrowserExited) || !ctx.restart) throw err;
    restarted = await ctx.restart(ctx, err);
    waited = !restarted;
    client = await reconnect(ctx, () => connect({ ...opts, spawn: false }));
  } finally {
    takeNotice(ctx, restarted, waited);
  }
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

/** After a restart nothing spawns: a daemon missing now was ended by `close`,
 *  or by a kill during the restart's stop (#152). */
async function reconnect(ctx: CommandContext, connect: () => Promise<DaemonConnection>): Promise<DaemonConnection> {
  try {
    return await connect();
  } catch (err) {
    if (!(err instanceof NoDaemon)) throw err;
    if (await Bun.file(statePath(ctx.session)).exists()) throw new BrowserExited(await browserExited(ctx.session));
    throw new UserError(`session '${ctx.session}' was closed while this command waited to restart it`);
  }
}

/** The notice a restart left in the session (ET-29), unless a restart is still running.
 *  The restarter takes its own even when a command it held off now holds the lock (#171).
 *  A command that waited on the restart gets it too, and leaves it for the rest (ET-44).
 *  An MCP server also gets a delivered one that is newer than itself, once (#261). */
function takeNotice(ctx: CommandContext, own: boolean, waited: boolean): void {
  if (!ctx.notices || (!own && otherHolder(ctx.session) !== null)) return;
  const r = ctx.restarts;
  const late = r !== undefined && !own && !waited;
  const n = readNotice(ctx.session, waited || late);
  if (!n.text || ctx.notices.includes(n.text)) return;
  const seen = r?.seen.get(ctx.session);
  if (r && n.mtimeMs <= (seen ?? (late && n.delivered ? r.since : -Infinity))) return;
  ctx.notices.push(n.text);
  const deliver = !waited && !n.delivered;
  if (!deliver && !r) return;
  ctx.acks?.push(() => {
    if (deliver) markDelivered(ctx.session, n.text);
    r?.seen.set(ctx.session, n.mtimeMs);
  });
}

export function emptyState(name: string): SessionState {
  return { name, url: "", title: "", refs: [], updatedAt: 0 };
}

export async function loadRef(session: string, ref: string) {
  const prev = await loadState(session);
  if (!prev) throw new UserError("no open page. Run 'bowser open <url>' first.");
  return { prev, target: resolveRef(prev, ref), doc: prev.doc };
}

/** Snapshots the page and saves its refs as the session's. */
export async function takeSnapshot(session: string, c: DaemonConnection): Promise<SnapshotResult> {
  const snap = await readSnapshot(c);
  await saveSnapshot(session, snap);
  return snap;
}

export const readSnapshot = async (c: DaemonConnection) => (await c.request("evaluate", [SNAPSHOT_SCRIPT])) as SnapshotResult;

export async function saveSnapshot(session: string, snap: SnapshotResult): Promise<void> {
  await saveState({
    ...(await loadState(session)),
    name: session,
    url: snap.url,
    title: snap.title,
    refs: snap.refs,
    doc: snap.doc,
    updatedAt: Date.now(),
  });
}

/** The selector of the ref's element in the live page, computed now. A ref
 *  from another document than `doc`, the one its snapshot ran in, fails here
 *  (#105). The resolve waits for a pending navigation, so it runs in the
 *  document the action will land in. A ref whose element is
 *  gone fails before any action with playwright-cli's message; acting on the saved
 *  selector instead would wait out the op timeout or hit whatever element
 *  moved into its place. So does one whose element's role or name changed
 *  since the snapshot (#80). With `enabled`, a disabled element fails too, at
 *  once, and nothing is clicked (F20). With `hit`, so does one another
 *  element covers at its click point (#112). One daemon round trip. */
export async function liveSelector(
  c: DaemonConnection,
  target: Ref,
  opts: { enabled?: boolean; doc?: string; hit?: boolean | "label"; scroll?: boolean } = {},
): Promise<string> {
  const ref = target.id;
  const selector = await c.request("resolve", [resolveRefScript(target, opts)]);
  if ((selector as { gone?: unknown } | null)?.gone === true) throw goneError(ref);
  const changed = (selector as { changed?: { role: string; name: string } } | null)?.changed;
  if (changed) {
    throw new UserError(
      `ref '${ref}' now points to ${changed.role} ${JSON.stringify(changed.name)}, not ${target.role} ${JSON.stringify(target.name)}; take a new snapshot`,
    );
  }
  if (opts.enabled && (selector as { disabled?: unknown } | null)?.disabled === true) {
    throw new UserError(`ref '${ref}' is disabled`);
  }
  const covered = (selector as { covered?: { role: string; name: string; tag: string } } | null)?.covered;
  if (covered) {
    const by = covered.name ? `${covered.role} ${JSON.stringify(covered.name)}` : `${covered.role} <${covered.tag}>`;
    throw new UserError(
      `ref '${ref}' (${target.role} ${JSON.stringify(target.name)}) is covered by ${by} at its click point; take a new snapshot or close what covers it`,
    );
  }
  if (typeof selector !== "string") {
    throw new UserError(`ref '${ref}' not found in the current page snapshot. Try capturing new snapshot.`);
  }
  return selector;
}

export const goneError = (ref: string) => new UserError(`ref '${ref}' is from a page that is no longer loaded; take a new snapshot`);

export function acted<T>(ref: string, answer: T | Gone): T {
  if (isGone(answer)) throw goneError(ref);
  return answer;
}

/** Every command answers the same way: a JSON object under --json, a line
 *  otherwise. The object is stringified here so all commands agree on it. */
export function reply(ctx: CommandContext, json: Record<string, unknown>, text: string): string {
  return ctx.json ? JSON.stringify(json) : text;
}

/** One answered dialog, as `["confirm" dialog with message "sure?"]: accepted`. */
function dialogLine(d: DialogReport): string {
  // No hint for an alert: accepting and dismissing it are the same.
  const what = d.unanswered && d.type !== "alert" ? "dismissed (run dialog-accept before the action to accept it)" : d.state;
  return `[${JSON.stringify(d.type)} dialog with message ${JSON.stringify(d.message)}]: ${what}`;
}

/** `reply` for a command that acts on the page: the dialogs the daemon
 *  answered while it ran follow the answer as playwright-cli's
 *  `### Modal state` (`dialogs` under --json, without `unanswered`). */
export function replyPage(ctx: CommandContext, c: DaemonConnection, json: Record<string, unknown>, text: string): string {
  const modal = modalState(c);
  if (!modal) return reply(ctx, json, text);
  return reply(ctx, { ...json, ...dialogsJson(c) }, `${text}\n${modal}`);
}

/** The `### Modal state` section for the dialogs `c` reported, or "". */
export function modalState(c: DaemonConnection): string {
  return modalLines(c.dialogs());
}

/** A page timer can answer hundreds of dialogs between commands (ET-14). */
const MAX_DIALOGS = 20;

function modalLines(dialogs: DialogReport[]): string {
  if (!dialogs.length) return "";
  const more = dialogs.length - MAX_DIALOGS;
  const lines = dialogs.slice(0, MAX_DIALOGS).map((d) => `- ${dialogLine(d)}`);
  return ["### Modal state", ...lines, ...(more > 0 ? [`- and ${more} more dialogs`] : [])].join("\n");
}

/** The `### Modal state` section of a failed page command: the dialogs
 *  answered while it ran, which `withPageClient` hangs on its error; or "". */
export function failedModalState(err: unknown): string {
  const dialogs = err instanceof Error ? (err as Error & { dialogs?: DialogReport[] }).dialogs : undefined;
  return Array.isArray(dialogs) ? modalLines(dialogs) : "";
}

/** The reported dialogs as --json gives them, without `unanswered`; {} when there are none. */
export function dialogsJson(c: DaemonConnection): { dialogs?: Omit<DialogReport, "unanswered">[]; dialogsOmitted?: number } {
  const all = c.dialogs();
  if (!all.length) return {};
  const dialogs = all.slice(0, MAX_DIALOGS).map(({ unanswered: _, ...d }) => d);
  return all.length > MAX_DIALOGS ? { dialogs, dialogsOmitted: all.length - MAX_DIALOGS } : { dialogs };
}

/** `withClient` for a command that prints the dialogs the daemon answered
 *  (through `replyPage` or `modalState`): only such a command takes them,
 *  so a report is never lost to one that would not print it. */
export function withPageClient<T>(ctx: CommandContext, fn: (c: DaemonConnection) => Promise<T>, opts: ConnectOptions = {}): Promise<T> {
  return withClient(
    ctx,
    async (c) => {
      c.reportDialogs();
      try {
        return await fn(c);
      } catch (err) {
        // The daemon handed this command its reports, so they are printed with
        // the error or never: the error stays the same object (its class sets
        // the exit code), and the dialogs ride along on it.
        const dialogs = c.dialogs();
        if (dialogs.length === 0) throw err;
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { dialogs });
      }
    },
    opts,
  );
}

/** After an action that may have navigated, persist the page the daemon
 *  reports while keeping the session's refs. */
export async function syncState(prev: SessionState, state: PageState): Promise<void> {
  await saveState({ ...prev, url: state.url, title: state.title, updatedAt: Date.now() });
}
