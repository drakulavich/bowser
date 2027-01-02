# `screenshot --full-page`: the whole page, joined from captures at the session's viewport (#373)

**Issue:** #373.
Consult: none: the measurement below decides between the options.
**Status:** accepted 2027-01-02.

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

`bowser screenshot --full-page` writes one image of the page from its top to its end, `innerWidth` wide, with option C. Without the flag nothing changes.

The daemon's `screenshot` op takes a `fullPage` argument and does it all, so no other command lands between two captures:

1. Set every `loading="lazy"` image to `eager` and wait for the page's images, up to the 5 s the web fonts already have,
   in the same wait.
2. Turn off the page's scroll snapping. Give `position: sticky` elements `position: relative` with `inset: auto`: each then shows once, at its place in the flow.
3. Read the page's height, `document.scrollingElement.scrollHeight`. Scroll to 0, then on by the viewport's height, less a horizontal scrollbar that takes room (a Mac with a mouse), until the height is reached, always at
   the left edge and at once (`behavior: "instant"`); at each stop wait two animation frames, read `scrollY`, capture.
   Before the second capture, `position: fixed` elements get `opacity: 0`, so each shows once, where the first screen has it.
4. Put back the styles, each image's `loading` and the scroll position, also when a capture failed. Setting `loading` back to `lazy` keeps the
   loaded image and sends no request (measured).

The height is not the larger of the document's and the body's: when `<body>` is the element that scrolls, its `scrollHeight` was 3000 and the
window's 600 (measured), and the first screen would repeat down the image. Such a page gets the "scrolls on its own" note instead.

`visibility: hidden` on fixed and sticky elements was tried first. A child with its own `visibility: visible` stayed in every
screen (the carets of Wikipedia's sidebar), and a sticky bar halfway down the page was lost. With rules 2 and 3 both are right.

### Joining

`Bun.Image` cannot join images, and a PNG keeps its rows in order, so the join needs no image library: inflate each capture, undo its row filters, and
write its rows to one deflate stream. The browser stops the last scroll short of its target, so the rows between `scrollY` and the target are dropped from that capture: the one before it has them. Only one
capture is held unpacked: 16 MB at 1280×800, against 604 MB for the whole MDN page.

`--scale` and `.jpg` then go over the joined PNG as they do over a viewport today. That unpacks it all: the MDN page took 0.4 s and
1.4 GB for a moment.

### The reply

`wrote /…/out.png (2560×59030)`, as today. What the image lacks is added to it:

| When | Added | `--json` |
|---|---|---|
| fonts or images still loading after 5 s | `; fonts or images still loading` | `"stillLoading":true` |
| the page is taller after the last capture than at the first | `; the page grew from 4240 to 9000 px, the image ends at 4240` | `"grewTo":9000` |
| an element at least half the viewport tall scrolls vertically, whether the page does or not; the tallest is named | `; <main> scrolls on its own, only its visible part is in the image` | `"scroller":"main"` |
| the page is wider than the viewport | `; the page is 2000 px wide, the image shows the first 1280` | `"pageWidth":2000` |

Without `--full-page` the font note and `fontsLoading` stay as they are.

## Examples

| Input | Expected |
|---|---|
| the local page above | 4240 px times the pixel ratio; the last row is the footer's, the lazy image is there |
| a fixed header | once, at the top |
| a sticky bar 1500 px down | once, 1500 px down |
| `padding-top: 50vh`, then a footer | the height the session's viewport gives, and the footer |
| a page shorter than the viewport, its images loaded | the same image as without the flag |
| the page already scrolled to its end, its last screen partial | starts at the top; no row twice or missing |
| `html, body { height: 100% }` and a 3000 px `<main>` | 3000 px |
| `scroll-snap-type: y mandatory`, which would move each stop | no row twice or missing |
| a page that hides what sticks out at the right (`overflow-x: hidden`) | no "wide" note |
| scrollbars that take room | no row of the page is hidden by one |
| a 2000 px wide table | the left `innerWidth`, and the "wide" note |
| a page that scrolls and has a tall `overflow: auto` pane | the whole page, and the "scrolls on its own" note |
| a list that loads more when scrolled | the height at the start, and the "grew" note |
| an app whose `<main>` scrolls | the viewport, and the "scrolls on its own" note |
| an image that never answers | written after 5 s, with the "still loading" note |
| past the command's time limit, at any step | no further capture, no file, the page put back |
| a page whose `scroll` listener goes back to the top | an error, `the page does not scroll to 300 px: it went to 0`, no file |
| a page that became shorter while it was captured | the image ends where the page does |
| the page replaced before the last capture is done | an error, no file |
| a viewport with no height beside its scrollbar | an error before the first capture |
| the page after any of these | the same scroll position, styles and `loading` as before; WebKit may write a `style` attribute anew (`top: 0` as `top: 0px`) |

## Left as it is

- A fixed bar at the bottom shows at the bottom of the first screen, not of the page.
- A vertical scrollbar that takes room is in the image at the right, as in a plain `screenshot`. Hiding it with `scrollbar-width` or
  `::-webkit-scrollbar` worked on a page with its own scrollbar style and not on CI's Mac.
- The page sees the scrolling: what it does on `scroll` (a header that hides, content that fades in) can show.
- An element inside the page that scrolls is not captured whole. The tallest is named when it is at least half the viewport tall; smaller ones, such as a
  code block, are cut without a note.
- A page wider than the viewport is cut at the right, and the note says so: `resize` to its width first.
- Without the flag, `screenshot` does not wait for images.
- The command's 30 s limit holds: 100,000 px took 12 s, 200,000 px 24 s. A longer page fails, writes nothing, and is put back.
- Above 268 million pixels `Bun.Image` refuses `--scale` and `.jpg`; the PNG is written.

## Definition of Done

- [x] `BOWSER_E2E=1 bun test tests/e2e-full-page.test.ts` passes, one test per example; the 100vh one and the lazy one look for the last row and the image in the PNG.
      Today: no such file.
- [x] `bun test tests/commands.test.ts -t "#373"` passes: the flag reaches the daemon, and each note in text and `--json`. Today: 0 tests match.
- [x] `bowser screenshot --full-page` on the three real pages above writes an image as tall as the page. Today: `unknown flag: --full-page`.
- [x] README, `docs/commands.md`, `SKILL.md` and `skills/bowser/references/commands.md` name the flag in `screenshot`'s row; `tests/docs-drift.test.ts` still refuses a claim that every screenshot is the full page.
- [x] `bun run check` passes.
