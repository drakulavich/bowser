// playwright-cli's getByRole locator, accepted where an action takes a ref.

import type { AriaNode } from "../snapshot.ts";
import { loadState } from "../state.ts";
import { takeSnapshot, withClient, type CommandContext } from "./context.ts";
import { UserError } from "../errors.ts";

interface RoleLocator {
  role: string;
  name?: string;
  exact?: boolean;
}

const MAX_MATCHES = 20;
const LOCATOR = /^getByRole\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,\s*\{(.*)\}\s*)?\)$/s;
const OPTION = /\s*(?:name\s*:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1|exact\s*:\s*(true|false))\s*(?:,\s*|$)/sy;

const unescape = (s: string) => s.replace(/\\(.)/gs, "$1");

function parseLocator(text: string): RoleLocator {
  const usage = new UserError(`usage: a locator is getByRole('<role>', { name: '<name>', exact: true }), both options optional; got ${text}`);
  const [, , role, options = ""] = LOCATOR.exec(text) ?? [];
  if (!role) throw usage;
  const locator: RoleLocator = { role };
  const option = new RegExp(OPTION);
  while (option.lastIndex < options.trimEnd().length) {
    const m = option.exec(options);
    if (!m) throw usage;
    if (m[3]) locator.exact = m[3] === "true";
    else locator.name = unescape(m[2]!);
  }
  return locator;
}

/** As Playwright matches a name: a part of it in any case, or with `exact` all of it as written. */
function matches(node: { role: string; name: string }, { role, name, exact }: RoleLocator): boolean {
  if (node.role !== role) return false;
  if (name === undefined) return true;
  const wanted = name.replace(/\s+/g, " ").trim();
  return exact ? node.name === wanted : node.name.toLowerCase().includes(wanted.toLowerCase());
}

export function find(tree: Array<AriaNode | string>, locator: RoleLocator): AriaNode[] {
  return tree.flatMap((n) => (typeof n === "string" ? [] : [...(matches(n, locator) ? [n] : []), ...find(n.children, locator)]));
}

const line = (n: AriaNode) => `${n.ref ?? "no ref"} (${n.role} ${JSON.stringify(n.name)})`;

/** The ref an action's first argument names: a ref as it is, or the one element a getByRole locator matches now. */
export async function refOf(ctx: CommandContext, target: string): Promise<string> {
  if (!target.startsWith("getByRole(")) return target;
  const locator = parseLocator(target);
  if (!(await loadState(ctx.session))) throw new UserError("no open page. Run 'bowser open <url>' first.");
  const { tree } = await withClient(ctx, (c) => takeSnapshot(ctx.session, c));
  const found = find(tree, locator);
  const [first] = found;
  if (!first) {
    const name = locator.name === undefined ? "" : ` named ${locator.exact ? "exactly " : ""}${JSON.stringify(locator.name)}`;
    throw new UserError(`no ${locator.role}${name} on the page; run 'bowser snapshot' to see what is there`);
  }
  if (found.length > 1) {
    const more = found.length - MAX_MATCHES;
    const lines = [...found.slice(0, MAX_MATCHES).map(line), ...(more > 0 ? [`and ${more} more`] : [])];
    throw new UserError(`${target} matches ${found.length} elements; use one's ref:\n  ${lines.join("\n  ")}`);
  }
  if (!first.ref) throw new UserError(`${first.role} ${JSON.stringify(first.name)} takes no action: it has no size or ignores the pointer`);
  return first.ref;
}
