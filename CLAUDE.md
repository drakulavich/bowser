# CLAUDE.md

If something in this repo surprises or confuses you, say so where the next reader will see it: in the PR, in your report, or in a code comment at the spot. If the next agent would fall into the same trap, also add a line here.

Every line below traces to a real failure that no test or type check catches. When code or a test makes a line unnecessary, delete the line.

## Checking a change

- `bun test` skips every browser test and does not type-check or lint. Before calling a change done, run `bun run check`; for a daemon, browser or page-script change, also the browser tests that drive it, `BOWSER_E2E=1 bun test tests/e2e-<area>`; CI runs the rest, but not `e2e-compat` or the tests that need `BOWSER_E2E_NET=1`. (PR #23, PR #46)

## Code traps

- An op that acts on the page belongs in `ACTS` (`src/daemon/server.ts`). (#7, F10 in PR #46, #51)
- The plugin's MCP server stays inline in `.claude-plugin/plugin.json`. The plugin root is the repo root, so a root `.mcp.json` would also become a project MCP server for everyone who opens this repo in Claude Code. (#147)

## Git

- If a push that changes `.github/workflows/` is refused for a missing `workflow` scope, run `gh auth setup-git`. (ed1d6b1)
- A squash-merge of a branch cut from local commits on `main` leaves local `main` diverged. Fix it with `git reset --hard origin/main`, not a merge. (ed1d6b1)
