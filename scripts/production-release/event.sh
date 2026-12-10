#!/usr/bin/env bash
set -euo pipefail
event="${1:?Missing event}"
attempt="${2:?Missing attempt}"
pages_sha="${3:-}"
case "$event" in
  published|production_verified|detected|recovered|unresolved) ;;
  *) exit 2 ;;
esac
[[ "$attempt" == 1 || "$attempt" == 2 ]]
[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]]
[[ -z "$pages_sha" || "$pages_sha" =~ ^[0-9a-f]{40}$ ]]
jq -cn --arg event "$event" --arg at "$(date -u +%FT%TZ)" --arg sha "$GITHUB_SHA" \
  --arg run "${GITHUB_RUN_ID:?}" --arg run_attempt "${GITHUB_RUN_ATTEMPT:?}" \
  --argjson attempt "$attempt" --arg pages "$pages_sha" \
  '{event:$event,at:$at,source_sha:$sha,run_id:$run,run_attempt:$run_attempt,attempt:$attempt,pages_sha:(if $pages == "" then null else $pages end)}' \
  >> "${RUNNER_TEMP:?}/pages-events.ndjson"
