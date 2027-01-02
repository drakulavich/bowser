# `markdown` reports citations it could not resolve (#345)

**Issue:** #345.
Consult: none: the open points were facts about ChatGPT's markup, and the measurement below settles them.
**Status:** accepted 2027-01-02. The markup was measured the same day.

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
| A second click on "Sources" while the panel is open | refused: the button is covered; `press Escape` closes the panel |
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

Once the panel is open, its links are printed after the page's text, and the line says so:

```
57 citations have no address in the text; the open panel's 18 links are at its end. 'bowser press Escape' closes the panel
```

- The line depends on two facts only: the page has citations, and the panel is open or not. It does not judge whether the panel
  covers them all. A panel opened from one citation reads "1 link is at its end", and the reader sees 57 against 1.
- `--json` adds `unresolvedCitations`: `{ count: 57, ref: "e2627" }`, or `{ count: 57, panelLinks: 18 }` with the panel open. The `markdown` field stays the page's text.
- `--filename` prints the line after `wrote …`, and its `--json` has the same field. The file holds only the page's Markdown.
- On a page with no citations the output is unchanged and there is no new field.

### What counts as a citation

For `markdown` without a ref, a `button[aria-haspopup="dialog"][aria-label]` inside `main` that is visible. Other sites label popup buttons too, so
the line also needs a button "Sources" to click, which replaces a check of the host and lets a local fixture test the rule. The snapshot alone decides
whether there is one, in a session and for `markdown <url>` alike: the page script does not look for it.

### Where the ref comes from

When there are citations and the panel is closed, `cmdMarkdown` evaluates `SNAPSHOT_SCRIPT`
and takes the last `button` named exactly "Sources". With no such ref (the button is hidden, disabled, or gone by then) there is no line and no field, and nothing is saved; else its refs are saved as `snapshot` saves them. Refs stay with their elements, so the ones the
caller already holds keep working. On a page with several answers that is the last answer's list; the others are not offered. The cost is one more evaluation (20 to 70 ms on a large page), on every page with a labelled popup button in `main`, one without "Sources" included. Nothing new is stored.

### `markdown <url>`

Its browser ends with the command, so a ref would lead nowhere. The line there leaves the address out, which a shell may split at `?` or `&`: `57 citations have no address here: open the page with 'bowser open', then run 'bowser markdown'`, and
the field has the count alone, also on a page that loads with its panel open. In a session with a name the commands in the line carry `-s=<name>`.

### The second read

`#assistant-sources-dialog[open]` is converted after `<main>`, so `markdown` prints every link of the panel. While the panel is
not open yet, or the click came too early, the first line is printed again with a fresh ref, and the
caller repeats the step. With the panel open no click is offered, since it would be refused: after one citation's panel, `press Escape` and
`markdown` give the ref of the full list. The panel takes up to a second to close too, and until then it counts as open. `markdown` itself does not wait.

## Alternatives

- **Open the panel inside `markdown`**, as the YouTube step does. One call instead of three, but it changes the
  page and has to retry a click the page ignored. #345 names it as the larger option.
- **Drop the line once the panel names every citation's site.** It needs a match of labels against links, which two articles of one
  site already fool, and with one citation's panel open it would offer a click that is refused.
- **Print each button's text in place.** It shows the site's name but still no address.

## Examples

| Input | Expected |
|---|---|
| 2 citations, "Sources" is `e9` | last line `2 citations have no address here: run 'bowser click e9', then 'bowser markdown' again` |
| 1 citation | `1 citation has no address here: …` |
| Follow-up suggestions in an `li` and "Sources", no citations | no line |
| Labelled popup buttons, no "Sources" button | no line |
| 2 citations, "Sources" is hidden (`display`, `visibility`, `aria-hidden`, a closed `details`, no size) or disabled | no line, for `markdown <url>` too |
| 2 citations, one of them hidden in such a way | `1 citation has no address here: …` |
| `markdown <url>`, 2 citations | `2 citations have no address here: open the page with 'bowser open', then run 'bowser markdown'` |
| A closed sign-in `dialog[data-bottom-sheet]` with links | none of its links is printed |
| 2 citations, the open panel lists 3 links | the 3 links after the page's text, then `2 citations have no address in the text; the open panel's 3 links are at its end. …` |
| 2 citations, the open panel holds one citation's link | that link, then `… the open panel's 1 link is at its end. …`; no `click` in the line |
| `markdown e3` on a paragraph with a citation | no line |

## Definition of Done

- [x] `bun test tests/commands.test.ts -t "#345"` passes: both lines, their singulars, `--json`, `--filename`.
- [x] `BOWSER_E2E=1 bun test tests/e2e-markdown.test.ts -t "#345"` passes on a fixture with the measured markup, one test per page example above.
- [x] On the page from #345, the first `markdown` ends with the count and the ref; after `click <that ref>` the second prints all 18 addresses the panel lists.
- [x] `docs/commands.md`, `SKILL.md` and `CHANGELOG.md` describe the line and the `--json` field.
