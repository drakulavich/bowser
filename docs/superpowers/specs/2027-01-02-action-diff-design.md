# `click --diff`: the action's reply says what it changed (#379)

**Issue:** #379.
Consult: none: the user chose the flag; the measurement below settles the rest.
**Status:** accepted 2027-01-02.

## Problem

After a click or a `fill` an agent takes another snapshot to see what changed, and gets the whole tree again: 430 of 588 `snapshot`
calls in past sessions. 236 of the 588 went into `grep`, which shows only what the agent thought to look for. A menu that opened is 1,600
characters; the page around it is 160,000.

## Measured

Bun 1.5.0, WebKit, 2027-01-02, on the five pages and actions of the issue's item 1. "Changed" is what the reply below prints; "full" is the
snapshot an agent takes today. Two runs gave the same sizes.

| Page, action | Full, characters | Changed | Lines | The action | Added time |
|---|---|---|---|---|---|
| GitHub, open the "Code" menu | 160,320 | 1,644 | 31 | 127-144 ms | 63-101 ms |
| Wikipedia, `fill` the search | 341,076 | 245 | 6 | 224-267 ms | 98-102 ms |
| Bootstrap, submit an empty form | 114,732 | 444 | 7 | 130-133 ms | 37-54 ms |
| MDN, open the "HTML" menu | 126,491 | 2,680 | 78 | 118-121 ms | 42-46 ms |
| DataTables, `fill` the filter | 43,721 | 5,743 | 118 | 231-235 ms | 56 ms |

- **Size:** median 1,644 characters, 1% of the snapshot. A plain line diff had a median of 4%: lines where only `[active]` or `[covered]`
  moved are left out here, and a removed line loses its indentation. The table still counts the old line of an element that stayed; the
  reply no longer has it.
- **Time:** 37 to 102 ms per action: a snapshot before (17-36 ms), one after (19-71 ms), the comparison (1-5 ms). The `bowser snapshot` call
  it replaces takes 24 to 83 ms, and a turn of the agent.
- **Too early in 1 of 5:** Wikipedia's suggestions, 10,000 characters, came 0.46 s after `fill` had returned.

## Change

`click`, `fill`, `press`, `select`, `check` and `uncheck` take `--diff`. Without it nothing changes, in the reply or in the time.

```
$ bowser click e174 --diff
clicked e174 (button "Code")
### Changed so far
+ - button "Code" [expanded] [ref=e174] [cursor=pointer]:
+   - generic [ref=e2182]:
…
```

1. The command snapshots the page, acts, and snapshots it again, all in its one connection, so no other command lands between. The second
   snapshot's refs are saved as the session's, as `snapshot` saves them: a printed ref works in the next `click`. After a new page or a failed
   second snapshot no refs are saved: the session keeps its refs and its document, so an old ref is refused on the new page, as today. The first is saved nowhere: the
   action still looks up the ref and the document the session had before the command, so a ref of an earlier page is refused as today.
2. Both trees are rendered as `snapshot` renders them, and compared as sets of lines, each counted as often as it occurs, without
   `[active]` and `[covered]`. First the lines that are gone, each after `- `, without indentation but with their own dash; then the new ones, after `+ `, with both. An element that is still
   there has only its new line: a gone line is printed when the second snapshot has no such ref, and without the ref. A ref is on one line only,
   so no order has to be matched. A list whose items only changed places is not reported.
3. The heading says "so far", since bowser cannot wait for requests on WebKit. It is the same whether the change is complete or not: the
   command cannot tell.

| When | The reply after `clicked …` | `--json` |
|---|---|---|
| something changed | the heading and the lines | `"changed":{"removed":[…],"added":[…]}` |
| more than 200 lines | the first 200, then `… and 340 more lines: run 'bowser snapshot'` | all lines |
| nothing changed | `nothing changed yet; for text that comes later: bowser wait-for --text <text>` | `"changed":{"removed":[],"added":[]}` |
| another document loaded | `a new page: <url>; run 'bowser snapshot'` | `"newPage":true` |
| the action worked, a step after it failed: reading the page's state, the second snapshot, the comparison, saving the session | `the changes cannot be listed; run 'bowser snapshot'`, exit 0: the action must not be repeated. The error is not quoted: it may hold the text just typed | `"changed":null`; `click`'s `url` is left out when the state could not be read or saved |
| the first snapshot failed | its error, and nothing is done | as today |
| the action failed | the error, as today | as today |

The fields of today's `--json` stay; `changed` or `newPage` is added to them.

`clicked e174` and the JSON's `ref` say what the command was given, as today; the refs for the next command are those of the new lines.

A dialog's `### Modal state` stays where it is, before the heading.

**Passwords:** the reply holds only what `snapshot` prints of the same page, so never the value of a password field. Once the page itself shows
the password as text, after a "show password" button, `snapshot` prints it today and so does the diff. `fill --stdin --diff` is a usage error:
piped text may be a secret in a plain field, and the diff would print what `--stdin` keeps out of the reply.

## Where the "before" comes from

| Option | Stored | Cost |
|---|---|---|
| A snapshot right before the action (chosen) | nothing | 17-36 ms per action |
| The session's last snapshot | its rendered tree, 44 to 341 KB, in the state file that every command reads | no time before the action |

The second would also show what changed between that snapshot and the action, as the action's own work. After `getByRole` (#382) there may be no
snapshot the agent has seen at all.

## Flag or default

**`--diff`, off by default:** the user's decision, 2027-01-02. The cost is paid only where the agent would have taken a snapshot next, and the skill
tells it to use the flag in place of that snapshot. The risk is that agents do not use it; counting `--diff` in past sessions a month later shows it.
On by default would cost each of ten fields in a form 37 to 102 ms, and change every reply that scripts and MCP clients read today.

## Examples

| Input | Expected |
|---|---|
| a click that opens a menu | the button's new line, the menu's lines; `click` on a ref from them works without a snapshot |
| `check` a todo | its checkbox's new line, nothing else |
| a click that only moves the focus | `nothing changed yet; …` |
| a click whose text comes 500 ms later | `nothing changed yet; …`, and `wait-for --text` then finds it |
| a link to another page | `a new page: …`, no tree; the next `click` on a ref of the old page is refused, also when the new page has one of that name |
| a link to `#part` of the page | not a new page |
| two equal lines without a ref, one removed | that line once, `- ` |
| 300 new lines | 200 and `… and 100 more lines: run 'bowser snapshot'` |
| `fill` a password field | the value is nowhere in the reply, in text and `--json` |
| a click that changes the button's own name | a new name is a new ref: the old line, `- `, without a ref, and the new one |
| a click that removes a button | its line, `- `, without the ref; the acknowledgement names it as today |
| `fill e4 --stdin --diff` | a usage error, exit 1, nothing typed |
| a click that fails (covered, disabled, gone) | today's error |
| any of the six without `--diff` | today's reply, and no snapshot is taken |

## Left as it is

- No waiting for the change. A bounded wait would add its time to the 4 of 5 that were complete.
- `snapshot --diff`, the issue's other form: it saves size but not the call. It can follow if agents still repeat snapshots.
- `type`, `hover` and the navigation commands.

## Definition of Done

- [x] `bun test tests/commands.test.ts -t "#379"` passes: each row of the reply table in text and `--json`, and the `--stdin` refusal. Today: 0 tests match.
- [x] `BOWSER_E2E=1 bun test tests/e2e-action-diff.test.ts` passes, one test per page example, the password one among them. Today: no such file.
- [x] `bowser click <ref> --diff` on GitHub's "Code" button prints the menu in under 3,000 characters. Today: `unknown flag: --diff`.
- [x] README, `docs/commands.md`, `SKILL.md` and its `references/commands.md` name the flag, and the skill says to use it in place of a snapshot after the action.
- [x] `bun run check` passes.
