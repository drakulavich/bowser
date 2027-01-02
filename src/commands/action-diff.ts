// --diff: an action's reply lists the lines of the page that it changed (#379).

import type { DaemonConnection } from "../daemon/protocol.ts";
import { treeLines, type SnapshotResult, type TreeLine } from "../snapshot.ts";
import { readSnapshot, replyPage, saveSnapshot, withPageClient, type CommandContext } from "./context.ts";

const MAX_LINES = 200;

type Answer = [json: Record<string, unknown>, text: string];

/** `withPageClient` for an action, which answers what today's reply holds and how to save the session after it; with `diff`, what it changed on the page is added. */
export function withAction(
  ctx: CommandContext,
  diff: boolean | undefined,
  act: (c: DaemonConnection) => Promise<[...Answer, sync?: () => Promise<void>]>,
): Promise<string> {
  return withPageClient(ctx, async (c) => {
    const before = diff ? await readSnapshot(c) : undefined;
    const [json, text, sync] = await act(c);
    if (!before) {
      await sync?.();
      return replyPage(ctx, c, json, text);
    }
    const [change, lines] = await changeSince(ctx.session, c, before, sync);
    const answer = replyPage(ctx, c, { ...json, ...change }, text);
    return ctx.json ? answer : `${answer}\n${lines}`;
  });
}

async function changeSince(session: string, c: DaemonConnection, before: SnapshotResult, sync?: () => Promise<void>): Promise<Answer> {
  let after: SnapshotResult;
  try {
    await sync?.();
    after = await readSnapshot(c);
    if (after.doc !== before.doc) return [{ newPage: true }, `a new page: ${after.url}; run 'bowser snapshot'`];
    await saveSnapshot(session, after);
  } catch (err) {
    // Not a failure: the action is done, and a caller that saw one would repeat it.
    return [{ changed: null }, `the changes cannot be listed: ${err instanceof Error ? err.message : String(err)}; run 'bowser snapshot'`];
  }
  const [old, now] = [treeLines(before.tree), treeLines(after.tree)];
  const refs = new Set(now.map((l) => l.ref));
  const removed = without(old, now)
    .filter((l) => !l.ref || !refs.has(l.ref))
    .map((l) => l.gone);
  const added = without(now, old).map((l) => l.text);
  const lines = [...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)];
  if (!lines.length) return [{ changed: { removed, added } }, "nothing changed yet; for text that comes later: bowser wait-for --text <text>"];
  const more = lines.length - MAX_LINES;
  const shown = ["### Changed so far", ...lines.slice(0, MAX_LINES), ...(more > 0 ? [`… and ${more} more lines: run 'bowser snapshot'`] : [])];
  return [{ changed: { removed, added } }, shown.join("\n")];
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
