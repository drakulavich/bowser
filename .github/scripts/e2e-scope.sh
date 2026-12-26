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

if passed_on_pr; then
  echo "e2e=false" >>"$GITHUB_OUTPUT"
  echo "e2e: skipped, the PR passed it on this tree"
else
  echo "e2e: runs"
fi
