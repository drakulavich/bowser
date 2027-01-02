# `markdown` reports citations it could not resolve (#345)

**Issue:** #345.
**Consult:** none: the open points were facts about ChatGPT's markup, and the measurement below settles them.
**Status:** draft for review. The markup was measured on 2027-01-02.

## Problem

On a shared ChatGPT page (`chatgpt.com/s/…`) a citation is a `<button>` with the site's name and no address.
`markdown` skips every button (`SKIP` in `src/page-scripts.ts`), so the citation leaves no trace, and the reader
concludes that the report has no sources. The addresses appear as links after a click on "Sources", and
`markdown` after that click still prints none of them: the panel is outside `<main>`.

## Measured

The page of #345, read with bowser 0.16.0 on WebKit, 2027-01-02. It opened with no Cloudflare check.

| What | Found |
|---|---|
| A citation | `<button type="button" aria-haspopup="dialog" aria-label="Auto1 Tech Blog">` in a `p`; the label may end in `, 2 sources` |
| `button[aria-haspopup="dialog"][aria-label]` inside `main` | 57, the citations and nothing else; 17 distinct sites |
| A visible button with text in a `p`, `li`, `td`, … (this spec's first rule) | 61: also three disabled follow-up suggestions and the "Sources" button, all in an `li` |
| The list's button | `<button type="button" aria-haspopup="dialog">Sources</button>`, no `aria-label`; one on this page, which has one answer |
| The panel | `<dialog id="assistant-sources-dialog" data-bottom-sheet role="dialog" open>`, heading "Sources", outside `main`, 18 links, all distinct |
| Other dialogs on the page | two closed `dialog[data-bottom-sheet]` (sign-in, clear chat) with 7 links and 1, so `data-bottom-sheet` alone does not name the panel |
| Before the first click | `#assistant-sources-dialog` is not in the document |
| The sign that it is open | its `open` attribute; the button shows nothing |
| A click on one citation | opens the same panel with that citation's 1 link |
| A second click on "Sources" while the panel is open | refused: the button is covered |
| Addresses in `markdown` before and after the click | 6 and 6 |

Three things about timing. A click made right after `open` did nothing, and the panel was still closed 3 s later; the
same click on a page that had been open longer worked. The panel then opened within about a second of the
click, not at once. A ref could be gone by the click because the page had rendered again.

Not measured: a page with several answers.

## Change

### Output

```
…the page's Markdown…

57 citations have no address here: run 'bowser click e2627', then 'bowser markdown' again
```

- `--json` adds `unresolvedCitations: { count: 57, ref: "e2627" }`. The `markdown` field stays the page's text.
- `--filename` prints the line in the reply. The file holds only the page's Markdown.
- With no unresolved citation, the output is unchanged and there is no new field.

### What counts as a citation

For `markdown` without a ref, `button[aria-haspopup="dialog"][aria-label]` inside `main`, and only when `main` also
holds a `button[aria-haspopup="dialog"]` whose whole text is "Sources". That button replaces a check of the host: other sites
label popup buttons too, but without it the line would have nothing to offer. It also lets a local fixture test the rule.

A citation is resolved when a link of the open panel starts with its label, less `, N sources`. All 17 sites of the
measured page match. So the panel one citation opens, with one link, does not silence the line for the rest. Two articles of one site
count as resolved together; the full list, which the line asks for, holds both.

### Where the ref comes from

When the count is above zero, `cmdMarkdown` evaluates `SNAPSHOT_SCRIPT` and saves its refs as `snapshot` does,
then takes the last `button` named exactly "Sources". Refs stay with their elements, so the ones the
caller already holds keep working. The cost is one more evaluation, on these pages only. Nothing new is stored.

### The second read

`#assistant-sources-dialog[open]` is converted after `<main>`, so `markdown` prints every link of the panel and drops the
line. While the panel is not open yet, or the click came too early, the line is printed again with a fresh ref, and the
caller repeats the step. `markdown` itself does not wait.

## Alternatives

- **Open the panel inside `markdown`**, as the YouTube step does. One call instead of three, but it changes the
  page and has to retry a click the page ignored. #345 names it as the larger option.
- **Print each button's text in place.** It shows the site's name but still no address.

## Examples

| Input | Expected |
|---|---|
| 2 citations, "Sources" is `e9` | last line `2 citations have no address here: run 'bowser click e9', then 'bowser markdown' again` |
| 1 citation | `1 citation has no address here: …` |
| Follow-up suggestions in an `li` and "Sources", no citations | no line |
| Labelled popup buttons, no "Sources" button | no line |
| A closed sign-in `dialog[data-bottom-sheet]` with links | none of its links is printed |
| The panel is open and lists both sites, one label ends in `, 2 sources` | every panel link after the page's text, no line |
| The panel holds only the first citation's link | that link, and `1 citation has no address here: …` |
| `markdown e3` on a paragraph with a citation | no line |

## Definition of Done

- [ ] `bun test tests/commands.test.ts -t "#345"` passes: the line, its singular, `--json`, `--filename`.
- [ ] `BOWSER_E2E=1 bun test tests/e2e-markdown.test.ts -t "#345"` passes on a fixture with the measured markup, one test per page example above.
- [ ] On the page from #345, `markdown`, `click <ref>`, `markdown` prints all 18 addresses the panel lists.
- [ ] `docs/commands.md`, `SKILL.md` and `CHANGELOG.md` describe the line.
