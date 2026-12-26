#!/usr/bin/env bash
# Writes e2e=false to $GITHUB_OUTPUT when the e2e job could only repeat a result.
# Anything it cannot establish, an API error included, leaves e2e to run.
set -uo pipefail

# A push to main whose tree is the one its PR's e2e job already passed on.
passed_on_pr() {
  [ "$GITHUB_EVENT_NAME" = push ] || return 1
  local api="repos/$GITHUB_REPOSITORY" head merged tested results
  head=$(gh api "$api/commits/$GITHUB_SHA/pulls" --jq '[.[] | select(.merged_at)][0].head.sha // empty') && [ -n "$head" ] || return 1
  merged=$(gh api "$api/git/commits/$GITHUB_SHA" --jq .tree.sha) && [ -n "$merged" ] || return 1
  tested=$(gh api "$api/git/commits/$head" --jq .tree.sha) || return 1
  [ "$merged" = "$tested" ] || return 1
  results=$(gh api -X GET "$api/commits/$head/check-runs" -f check_name='e2e (WebKit, macOS)' -f filter=latest \
    --jq '.check_runs[] | select(.app.slug == "github-actions").conclusion') || return 1
  # A run on the draft leaves a skipped check beside the real one.
  grep -qx success <<<"$results" && ! grep -qvxE 'success|skipped' <<<"$results"
}

changed_files() {
  local files='.[] | .filename, (.previous_filename // empty)' api="repos/$GITHUB_REPOSITORY"
  case $GITHUB_EVENT_NAME in
    pull_request) gh api --paginate "$api/pulls/$(jq -r .number "$GITHUB_EVENT_PATH")/files" --jq "$files" ;;
    # A forced push is not "ahead", and its list leaves out what it removed.
    push) gh api "$api/compare/$(jq -r .before "$GITHUB_EVENT_PATH")...$GITHUB_SHA" --jq "select(.status == \"ahead\").files | $files" ;;
    *) return 1 ;;
  esac
}

# Every changed file is one no browser test reads. A path not listed here runs e2e.
only_inert_files() {
  local files path
  files=$(changed_files) && [ -n "$files" ] || return 1
  # GitHub cuts a long list without a sign: a push at 300 files, a PR at 3000.
  [ "$(wc -l <<<"$files")" -lt 300 ] || return 1
  while IFS= read -r path; do
    case $path in
      src/* | tests/e2e* | tests/*/* | .github/workflows/test.yml | .github/workflows/actions.lock | .github/scripts/*) return 1 ;;
      *.md | LICENSE | knip.json | .gitignore | docs/* | bench/* | skills/* | scripts/* | tests/*.test.ts) ;;
      .github/* | .claude/* | .claude-plugin/* | .entire/*) ;;
      *) return 1 ;;
    esac
  done <<<"$files"
}

if passed_on_pr; then
  echo "e2e=false" >>"$GITHUB_OUTPUT"
  echo "e2e: skipped, the PR passed it on this tree"
elif only_inert_files; then
  echo "e2e=false" >>"$GITHUB_OUTPUT"
  echo "e2e: skipped, no changed file can affect it"
else
  echo "e2e: runs"
fi
