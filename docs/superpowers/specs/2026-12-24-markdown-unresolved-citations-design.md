# `markdown` reports citations it could not resolve (#345)

**Issue:** #345.
**Consult:** none: the open points are facts about ChatGPT's markup, which the measurement below settles.
**Status:** draft for review. The markup is not confirmed yet, see [Measure first](#measure-first).

## Problem

On a shared ChatGPT page (`chatgpt.com/s/…`) a citation is a `<button>` with the site's name and no address.
`markdown` skips every button (`SKIP` in `src/page-scripts.ts`), so the citation leaves no trace, and the reader
concludes that the report has no sources. The addresses appear as links after a click on "Sources".

A mock page run through today's `markdownScript` and `SNAPSHOT_SCRIPT` (Chromium, 2026-12-24) gave:

| Case | Result |
|---|---|
| `<p>Claim one <button>Paramount Tech</button>.</p>` | `Claim one .` |
| Refs from a snapshot before and after `markdown` | the same refs and document id |
| Panel links inside `<main>`, after the click | printed |
| Panel links outside `<main>`, after the click | **missing** |

The last row matters: a line that says "click and read again" is wrong if the second read cannot see the panel.

## Change

### Output

```
…the page's Markdown…

19 citations have no address here: run 'bowser click e57', then 'bowser markdown' again
```

- `--json` adds `unresolvedCitations: { count: 19, ref: "e57" }`. The `markdown` field stays the page's text.
- `--filename` prints the line in the reply. The file holds only the page's Markdown.
- When no "Sources" button is found, the line stops after "here" and `ref` is absent.
- With no unresolved citation, the output is unchanged and there is no new field.

### What counts as a citation

Only on `chatgpt.com/s/…`, and only for `markdown` without a ref: a button that is visible, has text, and sits
inside a `p`, `li`, `td`, `th`, `blockquote` or heading of the converted part of the page. On other sites a
button in a paragraph is usually an action, and the line would be noise.

### Where the ref comes from

When the count is above zero, `cmdMarkdown` evaluates `SNAPSHOT_SCRIPT` and saves its refs as `snapshot` does,
then takes the last `button` whose name starts with "Sources". Refs stay with their elements, so the ones the
caller already holds keep working. The cost is one more evaluation, on these pages only. Nothing new is stored.

### The second read

After the click, `markdown` prints every link of the panel and drops the line. If the panel is outside `<main>`,
its container is converted after `<main>`. The selector for the panel comes from the measurement.

## Alternatives

- **Open the panel inside `markdown`**, as the YouTube step does. One call instead of three, but it changes the
  page and depends on more of ChatGPT's markup. #345 names it as the larger option.
- **Print each button's text in place.** It shows the site's name but still no address, and needs the same rule
  for telling a citation from an action.

## Measure first

chatgpt.com answered a headless Chromium in the cloud session with a Cloudflare check, so this is run by
hand on the page from #345. It decides four things before any code:

1. Whether the citation rule finds the citations, and nothing else.
2. The accessible name of the "Sources" button, and whether there is one per answer.
3. Whether the panel is inside `<main>`, and a stable selector for it.
4. How the page shows that the panel is open.

## Examples

| Input | Expected |
|---|---|
| 2 citations, "Sources" is `e9` | last line `2 citations have no address here: run 'bowser click e9', then 'bowser markdown' again` |
| 1 citation | `1 citation has no address here: …` |
| 2 citations, no "Sources" button | `2 citations have no address here` |
| A "Copy" button outside any paragraph, no citations | no line |
| The same page on another host | no line |
| After the click, panel outside `<main>` | every panel link, no line |
| `markdown e3` on a paragraph with a citation | no line |

## Definition of Done

- [ ] The measurement's result is in this file, and the citation rule and panel selector match it.
- [ ] `bun test tests/commands.test.ts -t "#345"` passes: the line, its singular, the missing ref, `--json`, `--filename`.
- [ ] `BOWSER_E2E=1 bun test tests/e2e-markdown.test.ts -t "#345"` passes in CI on a fixture with the measured markup.
- [ ] On the page from #345, `markdown`, `click <ref>`, `markdown` prints every address the panel lists.
- [ ] `docs/commands.md`, `SKILL.md` and `CHANGELOG.md` describe the line.
