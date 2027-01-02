# `screenshot --full-page`: the whole page, joined from captures at the session's viewport (#373)

**Issue:** #373.
**Consult:** none: the measurement below decides between the options.
**Status:** draft for review.

## Problem

Agents know `screenshot --full-page` from `playwright-cli`; bowser answers `unknown flag: --full-page`. The way round it
(`eval` for the height, `resize`, capture, resize back) takes four calls and can lose part of the page silently.

The first version, in PR #372 and reverted there, made the viewport as tall as the page for one capture. Its reviews
found two flaws, and both replies said success:

- a `height: 100vh` block grows with the viewport and pushes the footer out of the image;
- an image with `loading="lazy"` below the first screen starts to load only after the resize, so it is missing.

## Measured

Bun 1.5.0, WebKit, pixel ratio 2, 2027-01-02. Prototypes against `Bun.WebView`, on a local page 4240 px tall: a fixed header, a 100vh
block, 3300 px of content, a lazy image served after 300 ms, a footer.

| Option | The image | Time |
|---|---|---|
| A. Resize to the page's height (PR #372) | 3940 px, the blue 100vh block to the last row: no content, no image, no footer | 0.2 s |
| B. Load lazy images, resize, pin every element whose height changed to its old height | right | 0.5 s |
| C. Load lazy images, scroll at the session's viewport, join the captures | right | 0.7 s |

B is the cheaper one, and it fails on more pages:

| Page | B | C |
|---|---|---|
| `padding-top: 50vh`, `margin-top: 20vh`, then a footer | footer lost | right |
| an element at `top: 100vh` | it is missing | right |
| `@media (min-height: 1000px)` hides a block | block lost | right |
| taller than 16384 px, the most `Bun.WebView` can resize to | cut | right |

The last row is not rare: of five public pages at 1280×800, two were taller (Bootstrap's form validation page 17218 px, MDN's `<dialog>` page 29515 px).

What C costs on real pages, at 1280×800:

| Page | Height | Captures | Time | PNG |
|---|---|---|---|---|
| Wikipedia, WebKit | 10683 px | 14 | 1.3 s | 7.1 MB |
| Bootstrap, form validation | 17218 px | 22 | 1.9 s | 6.4 MB |
| MDN, `<dialog>` | 29515 px | 37 | 3.0 s | 8.9 MB |

## Change

`bowser screenshot --full-page` writes one image of the whole page, `innerWidth` wide, with option C. Without the flag nothing changes.

The daemon's `screenshot` op takes a `fullPage` argument and does it all, so no other command lands between two captures:

1. Set every `loading="lazy"` image to `eager` and wait for the page's images, up to the 5 s the web fonts already have,
   in the same wait.
2. Give `position: sticky` elements `position: relative` with `inset: auto`: each then shows once, at its place in the flow.
3. Read the page's height. For each screen of it: scroll there at once (`behavior: "instant"`), wait two animation frames, capture.
   Before the second capture, `position: fixed` elements get `opacity: 0`, so each shows once, where the first screen has it.
4. Put back the styles and the scroll position, also when a capture failed.

`visibility: hidden` on fixed and sticky elements was tried first. A child with its own `visibility: visible` stayed in every
screen (the carets of Wikipedia's sidebar), and a sticky bar halfway down the page was lost. With rules 2 and 3 both are right.

### Joining

`Bun.Image` cannot join images, and a PNG keeps its rows in order, so the join needs no image library: inflate each capture, undo its row filters, and
write its rows to one deflate stream. Rows the last screen shares with the one before it are dropped. Only one
capture is held unpacked: 16 MB at 1280×800, against 604 MB for the whole MDN page.

`--scale` and `.jpg` then go over the joined PNG as they do over a viewport today. That unpacks it all: the MDN page took 0.4 s and
1.4 GB for a moment.

### The reply

`wrote /…/out.png (2560×59030)`, as today. What the image lacks is added to it:

| When | Added | `--json` |
|---|---|---|
| fonts or images still loading after 5 s | `; fonts or images still loading` | `"stillLoading":true` |
| the page is taller after the last capture than at the first | `; the page grew from 4240 to 9000 px, the image ends at 4240` | `"grewTo":9000` |
| the document does not scroll, and an element at least half the viewport tall does | `; <main> scrolls on its own, only its visible part is in the image` | `"scroller":"main"` |

Without `--full-page` the font note and `fontsLoading` stay as they are.

## Examples

| Input | Expected |
|---|---|
| the local page above | 4240 px times the pixel ratio; the last row is the footer's, the lazy image is there |
| a fixed header | once, at the top |
| a sticky bar 1500 px down | once, 1500 px down |
| `padding-top: 50vh`, then a footer | the height the session's viewport gives, and the footer |
| a page shorter than the viewport | the same image as without the flag |
| a page whose last screen is partial | no row twice |
| a list that loads more when scrolled | the height at the start, and the "grew" note |
| an app whose `<main>` scrolls | the viewport, and the "scrolls on its own" note |
| an image that never answers | written after 5 s, with the "still loading" note |
| the page after any of these | the same scroll position and `style` attributes as before |

## Left as it is

- A fixed bar at the bottom shows at the bottom of the first screen, not of the page.
- The page sees the scrolling: what it does on `scroll` (a header that hides, content that fades in) can show.
- An element inside the page that scrolls is not captured whole, only named.
- Without the flag, `screenshot` does not wait for images.

## Definition of Done

- [ ] `BOWSER_E2E=1 bun test tests/e2e-full-page.test.ts` passes, one test per example; the 100vh one and the lazy one look for the last row and the image in the PNG.
      Today: no such file.
- [ ] `bun test tests/commands.test.ts -t "#373"` passes: the flag reaches the daemon, and each note in text and `--json`. Today: 0 tests match.
- [ ] `bowser screenshot --full-page` on the three real pages above writes an image as tall as the page. Today: `unknown flag: --full-page`.
- [ ] README, `docs/commands.md` and `SKILL.md` name the flag in `screenshot`'s row; `tests/docs-drift.test.ts` still refuses a claim that every screenshot is the full page.
- [ ] `bun run check` passes.
