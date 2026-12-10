#!/usr/bin/env bash
set -euo pipefail

action="${1:?Missing phase}"
release_sha="${2:?Missing release SHA}"
folder="${3:?Missing artifact folder}"
[[ "$release_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "${GITHUB_REPOSITORY:-}" == 'nawoto/nawo.to' ]]
[[ "${GITHUB_REF:-}" == 'refs/heads/main' ]]
[[ "$(git remote get-url origin)" =~ ^https://github\.com/nawoto/nawo\.to(\.git)?$ ]]
branch=refs/heads/gh-pages
state="${RUNNER_TEMP:?}/pages-state"
summary="${GITHUB_STEP_SUMMARY:?}"

read_ref() {
  local name="$1" listing
  listing="$(git ls-remote origin "$name")"
  if [[ -z "$listing" ]]; then return; fi
  [[ "${listing#*$'\t'}" == "$name" ]]
  listing="${listing%%$'\t'*}"
  [[ "$listing" =~ ^[0-9a-f]{40}$ ]]
  printf '%s' "$listing"
}

[[ "$(read_ref refs/heads/main)" == "$release_sha" ]] || {
  echo 'main moved; refusing stale publication or recovery' >&2
  exit 1
}
request_pages_build() {
  # A GITHUB_TOKEN push does not trigger branch-based GitHub Pages by itself.
  # API refusal is not success: the exact-site smoke below still decides.
  if ! gh api -X POST repos/nawoto/nawo.to/pages/builds >/dev/null; then
    echo 'Pages build request was rejected; still verifying public responses.' >> "$summary"
  fi
}
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'

if [[ "$action" == publish ]]; then
  mkdir "$state"
  previous="$(read_ref "$branch")"
  if [[ -n "$previous" ]]; then
    git fetch --no-tags origin "$branch"
    [[ "$(git rev-parse FETCH_HEAD)" == "$previous" ]]
    mkdir "$state/prior"
    if git archive "$previous" CNAME index.html about/index.html sitemap-index.xml |
      tar -x -C "$state/prior" &&
      node scripts/production-release/live.mjs verify-snapshot "$state/prior"; then
      printf '%s\n' "$previous" > "$state/verified"
    else
      echo 'Prior Pages branch bytes could not be matched to the live site. No unverified automatic restore is allowed.' >> "$summary"
    fi
  fi
  [[ -z "$(find "$folder" \( -type l -o -name '.git' \) -print -quit)" ]]
  actual="$(cd "$folder" && pwd -P)"
  repo="$(git rev-parse --absolute-git-dir)"
  export GIT_INDEX_FILE="$state/index"
  git -C "$actual" --git-dir="$repo" --work-tree="$actual" add --all --force -- .
  tree="$(git write-tree)"
  parent=()
  if [[ -n "$previous" ]]; then parent=(-p "$previous"); fi
  published="$(git commit-tree "$tree" "${parent[@]}" -m "Publish nawo.to $release_sha")"
  [[ "$(read_ref refs/heads/main)" == "$release_sha" ]]
  if ! git push --force-with-lease="$branch:$previous" origin "$published:$branch"; then
    # One bounded retry only when the first push did not update the branch.
    [[ "$(read_ref "$branch")" == "$previous" ]]
    [[ "$(read_ref refs/heads/main)" == "$release_sha" ]]
    git push --force-with-lease="$branch:$previous" origin "$published:$branch"
  fi
  [[ "$(read_ref "$branch")" == "$published" ]]
  printf '%s\n' "$published" > "$state/published"
  bash scripts/production-release/event.sh published 1 "$published"
  request_pages_build
  printf 'Published source `%s` to Pages commit `%s`.\n' "$release_sha" "$published" >> "$summary"
elif [[ "$action" == recover ]]; then
  [[ -f "$state/verified" && -f "$state/published" ]] || {
    echo 'Unresolved: no verified previous Pages revision available for automatic recovery.' >> "$summary"
    exit 1
  }
  read -r previous < "$state/verified"
  read -r published < "$state/published"
  [[ "$previous" =~ ^[0-9a-f]{40}$ && "$published" =~ ^[0-9a-f]{40}$ ]]
  [[ "$(read_ref "$branch")" == "$published" ]] || {
    echo 'Unresolved: Pages moved after publication; avoiding overwrite.' >> "$summary"
    exit 1
  }
  restored="$(git commit-tree "$previous^{tree}" -p "$published" -m "Restore verified Pages tree $previous after $release_sha")"
  [[ "$(read_ref refs/heads/main)" == "$release_sha" ]]
  git push --force-with-lease="$branch:$published" origin "$restored:$branch"
  [[ "$(read_ref "$branch")" == "$restored" ]]
  bash scripts/production-release/event.sh published 2 "$restored"
  request_pages_build
  node scripts/production-release/live.mjs verify-restored "$state/prior"
  bash scripts/production-release/event.sh recovered 2 "$restored"
  printf 'Recovered: restored and verified Pages tree `%s`. main was not altered.\n' "$previous" >> "$summary"
else
  exit 2
fi
