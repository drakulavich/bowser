// Snapshot rendering: the page-side walker (SNAPSHOT_SCRIPT in page-scripts.ts)
// returns a SnapshotResult whose tree already carries every semantic decision
// (roles, names, text, refs, cursor). This file does layout only, in
// playwright-cli's aria-tree YAML: key, attribute order, YAML quoting,
// leaf/inline/block shapes, props, --depth, and the `### Page` wrapper.

import type { Ref } from "./state.ts";

export interface AriaNode {
  role: string;
  name: string; // "" = no name
  checked?: true | "mixed";
  disabled?: true;
  expanded?: true;
  active?: true;
  level?: number;
  pressed?: true | "mixed";
  selected?: true;
  covered?: true; // another element is on top of its centre now
  ref?: string; // "eN"
  cursor?: true; // walker already applied the no-ancestor-cursor rule
  props?: { url?: string; placeholder?: string };
  children: Array<AriaNode | string>; // strings are text lines, already normalized/merged
}

export interface SnapshotResult {
  url: string;
  title: string;
  tree: Array<AriaNode | string>; // top level after generic collapse (usually one node)
  refs: Ref[]; // every ref-bearing node, for state.json
  doc: string; // the document's id; its refs resolve only there
}

const YAML_WORDS = ["y", "n", "yes", "no", "true", "false", "on", "off", "null"];

/** playwright's yamlStringNeedsQuotes, plus tab (spec 3.5: any control char). */
function needsQuotes(s: string): boolean {
  return (
    s === "" ||
    /^\s|\s$/.test(s) ||
    /[\x00-\x1f\x7f-\x9f]/.test(s) ||
    /^[-&*\],?!>|@"'#%[]/.test(s) ||
    /:(\s|$)/.test(s) ||
    /\s#/.test(s) ||
    /[{}`]/.test(s) ||
    !isNaN(Number(s)) ||
    YAML_WORDS.includes(s.toLowerCase())
  );
}

const ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  '"': '\\"',
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

function quoteValue(s: string): string {
  if (!needsQuotes(s)) return s;
  return '"' + s.replace(/[\\"\x00-\x1f\x7f-\x9f]/g, (c) => ESCAPES[c] ?? "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0")) + '"';
}

function quoteKey(s: string): string {
  return needsQuotes(s) ? `'${s.replace(/'/g, "''")}'` : s;
}

function key(n: AriaNode): string {
  let k = n.role;
  if (n.name) k += " " + JSON.stringify(n.name);
  if (n.checked) k += n.checked === "mixed" ? " [checked=mixed]" : " [checked]";
  if (n.disabled) k += " [disabled]";
  if (n.expanded) k += " [expanded]";
  if (n.active) k += " [active]";
  if (n.level) k += ` [level=${n.level}]`;
  if (n.pressed) k += n.pressed === "mixed" ? " [pressed=mixed]" : " [pressed]";
  if (n.selected) k += " [selected]";
  if (n.covered) k += " [covered]";
  if (n.ref) k += ` [ref=${n.ref}]`;
  if (n.cursor) k += " [cursor=pointer]";
  return quoteKey(k);
}

/** The tree as YAML lines, no trailing newline. depth 0 = unlimited; with
 *  depth N a node at level N prints as a leaf but keeps its props and its
 *  inline text. */
export function renderTree(tree: Array<AriaNode | string>, depth = 0): string {
  return treeLines(tree, depth)
    .map((l) => l.text)
    .join("\n");
}

export interface TreeLine {
  text: string;
  /** The line without what moves with the focus or a cover: two lines are the same when this is. */
  same: string;
  /** The line of an element that is gone: no indentation, no ref. */
  gone: string;
  ref?: string;
}

export function treeLines(tree: Array<AriaNode | string>, depth = 0): TreeLine[] {
  const lines: TreeLine[] = [];
  const plain = (pad: string, text: string) => lines.push({ text: pad + text, same: pad + text, gone: text });
  const limit = depth || Infinity;
  const visit = (item: AriaNode | string, level: number): void => {
    if (level > limit) return;
    const pad = "  ".repeat(level);
    if (typeof item === "string") {
      plain(pad, `- text: ${quoteValue(item)}`);
      return;
    }
    const props: Array<[string, string]> = [];
    if (item.props?.url !== undefined) props.push(["url", item.props.url]);
    if (item.props?.placeholder !== undefined) props.push(["placeholder", item.props.placeholder]);
    const element = (end: string) => {
      const line = (n: AriaNode) => `- ${key(n)}${end}`;
      lines.push({
        text: pad + line(item),
        same: pad + line({ ...item, active: undefined, covered: undefined }),
        gone: line({ ...item, active: undefined, covered: undefined, ref: undefined }),
        ref: item.ref,
      });
    };
    const [only] = item.children;
    if (!props.length && item.children.length === 1 && typeof only === "string") {
      element(`: ${quoteValue(only)}`);
    } else if (!props.length && (!item.children.length || level === limit)) {
      element("");
    } else {
      element(":");
      for (const [name, value] of props) plain(`${pad}  `, `- /${name}: ${quoteValue(value)}`);
      for (const child of item.children) visit(child, level + 1);
    }
  };
  for (const item of tree) visit(item, 0);
  return lines;
}

/** playwright-cli's `### Page` / `### Snapshot` wrapper, no trailing newline. */
export function renderPage(snap: SnapshotResult, depth = 0, modalState = ""): string {
  const lines = ["### Page", `- Page URL: ${snap.url}`];
  if (snap.title) lines.push(`- Page Title: ${snap.title}`);
  if (modalState) lines.push(modalState);
  lines.push("### Snapshot", "```yaml", renderTree(snap.tree, depth), "```");
  return lines.join("\n");
}
