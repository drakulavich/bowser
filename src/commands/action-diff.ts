// --diff: an action's reply lists the lines of the page that it changed (#379).

import type { DaemonConnection } from "../daemon/protocol.ts";
import { treeLines, type SnapshotResult, type TreeLine } from "../snapshot.ts";
import { readSnapshot, replyPage, saveSnapshot, withPageClient, type CommandContext } from "./context.ts";

const MAX_LINES = 200;

type Json = Record<string, unknown>;

/** What an action answers. `after` is everything it does once the action is done; it gives the rest of the JSON. */
type Acted = [json: Json, text: string, after?: () => Promise<Json>];

/** `withPageClient` for an action; with `diff`, what it changed on the page is added to its reply. */
export function withAction(ctx: CommandContext, diff: boolean | undefined, act: (c: DaemonConnection) => Promise<Acted>): Promise<string> {
  return withPageClient(ctx, async (c) => {
    const before = diff ? await readSnapshot(c) : undefined;
    const [json, text, after] = await act(c);
    if (!before) return replyPage(ctx, c, { ...json, ...(await after?.()) }, text);
    let more: Json = {};
    let lines: string;
    try {
      more = { ...(await after?.()) };
      const now = await readSnapshot(c);
      if (now.doc !== before.doc) {
        more.newPage = true;
        lines = `a new page: ${now.url}; run 'bowser snapshot'`;
      } else {
        const [changed, listed] = changes(before, now);
        await saveSnapshot(ctx.session, now);
        more.changed = changed;
        lines = listed;
      }
    } catch {
      // Not a failure: the action is done, and a caller that saw one would repeat it. The error's text is the page's: it may quote a secret.
      more.changed = null;
      lines = "the changes cannot be listed; run 'bowser snapshot'";
    }
    const answer = replyPage(ctx, c, { ...json, ...more }, text);
    return ctx.json ? answer : `${answer}\n${lines}`;
  });
}

function changes(before: SnapshotResult, after: SnapshotResult): [changed: Json, text: string] {
  const [old, now] = [treeLines(before.tree), treeLines(after.tree)];
  const refs = new Set(now.map((l) => l.ref));
  const removed = without(old, now)
    .filter((l) => !l.ref || !refs.has(l.ref))
    .map((l) => l.gone);
  const added = without(now, old).map((l) => l.text);
  const lines = [...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)];
  if (!lines.length) return [{ removed, added }, "nothing changed yet; for text that comes later: bowser wait-for --text <text>"];
  const more = lines.length - MAX_LINES;
  const shown = ["### Changed so far", ...lines.slice(0, MAX_LINES), ...(more > 0 ? [`… and ${more} more lines: run 'bowser snapshot'`] : [])];
  return [{ removed, added }, shown.join("\n")];
}

/** The lines of `a` that `b` does not have, each counted as often as it occurs. */
function without(a: TreeLine[], b: TreeLine[]): TreeLine[] {
  const left = new Map<string, number>();
  for (const { same } of b) left.set(same, (left.get(same) ?? 0) + 1);
  return a.filter(({ same }) => {
    const n = left.get(same) ?? 0;
    left.set(same, n - 1);
    return n <= 0;
  });
}
