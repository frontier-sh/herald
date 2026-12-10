#!/usr/bin/env bash
#
# Pull the latest upstream Herald into your copy and open a pull request.
#
# Herald is distributed via the GitHub template, so your repo starts with no
# git history in common with upstream. A plain merge of unrelated histories has
# no base to compare against, so every line you changed (worker name, resource
# names, BASE_URL...) shows up as a conflict. This script avoids that by
# working out which upstream commit your repo last matched, and merging from
# there as a normal three-way merge. Your own edits are kept; upstream's
# changes are applied on top.
#
# How the base is found:
#   1. Each sync records the upstream commit it merged in .herald-upstream.
#      That file survives a squash-merged sync PR, so it's checked first.
#   2. If your history already contains upstream commits (an earlier sync PR
#      was merged with a merge commit), git's normal merge base is used.
#   3. Otherwise (first sync from the template, or an earlier sync PR was
#      squash-merged), the base is the upstream commit whose files exactly
#      match your newest matching commit: the template's initial commit, or
#      a squash-merged sync.
#   4. Set HERALD_BASE=<upstream sha> to name it yourself if neither works.
#
# If your edits and upstream's touch the same lines, the script stops so you
# can resolve them, rather than throwing your edits away. Pass --auto-resolve
# (or set HERALD_AUTO_RESOLVE=1) to take upstream's side of such conflicts
# instead; the PR then lists the files where your edits were replaced.
#
# Usage:   npm run update [-- --auto-resolve]
# Config:  HERALD_UPSTREAM         (default https://github.com/frontier-sh/herald.git)
#          HERALD_UPSTREAM_BRANCH  (default main)
#          HERALD_AUTO_RESOLVE     (set to take upstream's side of conflicts)
#          HERALD_BASE             (upstream commit to merge from, if detection fails)
set -euo pipefail

UPSTREAM="${HERALD_UPSTREAM:-https://github.com/frontier-sh/herald.git}"
UPSTREAM_BRANCH="${HERALD_UPSTREAM_BRANCH:-main}"
SYNC_BRANCH="sync/upstream"
UP_REF="upstream/${UPSTREAM_BRANCH}"
MARKER=".herald-upstream"

AUTO_RESOLVE=false
if [ -n "${HERALD_AUTO_RESOLVE:-}" ]; then
  AUTO_RESOLVE=true
fi
for arg in "$@"; do
  case "$arg" in
    --auto-resolve)    AUTO_RESOLVE=true ;;
    --no-auto-resolve) AUTO_RESOLVE=false ;;  # the default; kept for old docs
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: npm run update [-- --auto-resolve]" >&2
      exit 1
      ;;
  esac
done

if [ -n "$(git status --porcelain)" ]; then
  echo "Your working tree has uncommitted changes. Commit or stash them first." >&2
  exit 1
fi

# Default branch = whatever you currently have checked out.
BASE_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BASE_BRANCH" = "$SYNC_BRANCH" ]; then
  echo "Run this from your main branch, not $SYNC_BRANCH." >&2
  exit 1
fi

# Point the 'upstream' remote at the configured source (idempotent).
if git remote get-url upstream >/dev/null 2>&1; then
  git remote set-url upstream "$UPSTREAM"
else
  git remote add upstream "$UPSTREAM"
fi

echo "Fetching $UPSTREAM ($UPSTREAM_BRANCH)..."
git fetch --quiet upstream "$UPSTREAM_BRANCH"
UP_SHA="$(git rev-parse "$UP_REF")"

# Print "<our commit> <upstream commit>" for the newest commit on our
# first-parent history whose tree is identical to some upstream commit's tree.
find_synced_commit() {
  awk 'NR == FNR { if (!($1 in up)) up[$1] = $2; next }
       ($1 in up) { print $2, up[$1]; exit }' \
    <(git log --format='%T %H' "$UP_REF") \
    <(git log --first-parent --format='%T %H' HEAD)
}

# The upstream commit recorded by the last sync, if it's one we know about.
marked_base() {
  local sha
  [ -f "$MARKER" ] || return 1
  sha="$(grep -E -m1 '^[0-9a-f]{40}$' "$MARKER")" || return 1
  git merge-base --is-ancestor "$sha" "$UP_REF" 2>/dev/null || return 1
  echo "$sha"
}

record_marker() {
  cat > "$MARKER" <<EOF
# Upstream Herald commit this repo was last synced to. Written by
# \`npm run update\` so the next sync knows where to start, even if the
# sync PR was squash-merged. Don't edit by hand.
$UP_SHA
EOF
  git add "$MARKER"
}

GRAFT=""   # our commit to temporarily give an upstream parent, if needed
BASE=""
if [ -n "${HERALD_BASE:-}" ]; then
  BASE="$(git rev-parse --verify "${HERALD_BASE}^{commit}")"
  GRAFT="$(git rev-parse HEAD)"
  echo "Using HERALD_BASE $(git rev-parse --short "$BASE") as the upstream base."
elif BASE="$(marked_base)"; then
  GRAFT="$(git rev-parse HEAD)"
elif BASE="$(git merge-base HEAD "$UP_REF" 2>/dev/null)"; then
  :
else
  read -r GRAFT BASE < <(find_synced_commit) || true
  if [ -z "$BASE" ]; then
    cat >&2 <<EOF
Couldn't work out which upstream commit this repo was last synced from: none of
your commits match an upstream commit exactly, and there's no shared history.

Find the upstream commit your copy was made from (or last synced to) and run:
  HERALD_BASE=<sha> npm run update
EOF
    exit 1
  fi
  echo "No shared history with upstream; your commit $(git rev-parse --short "$GRAFT") matches upstream $(git rev-parse --short "$BASE"). Merging from there."
fi

BEHIND="$(git rev-list --count "${BASE}..${UP_REF}")"
if [ "$BEHIND" -eq 0 ]; then
  echo "Already up to date with upstream."
  exit 0
fi
echo "Behind upstream by ${BEHIND} commit(s). Building ${SYNC_BRANCH}..."

git checkout -B "$SYNC_BRANCH" "$BASE_BRANCH"

if [ -n "$GRAFT" ]; then
  # Tell git, locally and only for this merge, that our matching commit also
  # descends from the upstream base, so the merge below compares both sides
  # against it. The replace ref is removed on exit. The merge commit records
  # upstream as a real parent, so if the PR is merged with a merge commit,
  # the next sync finds the base without any of this.
  # shellcheck disable=SC2046  # parent list is intentionally word-split
  git replace -f --graft "$GRAFT" \
    $(git --no-replace-objects rev-parse "${GRAFT}^@") "$BASE" 2>/dev/null
  trap 'git replace -d "$GRAFT" >/dev/null 2>&1 || true' EXIT
fi

MERGE_MSG="Merge upstream Herald ($(git rev-parse --short "$UP_SHA"))"
OVERRIDDEN=""
merge_upstream() { git merge --no-ff --no-commit "$@" "$UP_REF"; }
if ! merge_upstream; then
  CONFLICTS="$(git diff --name-only --diff-filter=U)"
  if [ "$AUTO_RESOLVE" = true ]; then
    echo "Taking upstream's side of the conflicts (--auto-resolve)."
    git merge --abort
    if ! merge_upstream -X theirs; then
      record_marker
      echo >&2
      echo "Some conflicts can't be auto-resolved (e.g. a file deleted on one side). Resolve them, run 'git commit', then:" >&2
      echo "  git push -u origin $SYNC_BRANCH" >&2
      echo "  gh pr create --base $BASE_BRANCH --head $SYNC_BRANCH" >&2
      exit 1
    fi
    OVERRIDDEN="$CONFLICTS"
  else
    record_marker
    echo >&2
    echo "Your changes and upstream's overlap in:" >&2
    echo "$CONFLICTS" | sed 's/^/  /' >&2
    echo >&2
    echo "You're on $SYNC_BRANCH with the merge in progress. Resolve the conflicts, run 'git commit', then:" >&2
    echo "  git push -u origin $SYNC_BRANCH" >&2
    echo "  gh pr create --base $BASE_BRANCH --head $SYNC_BRANCH" >&2
    echo "Or run 'git merge --abort && git checkout $BASE_BRANCH' and re-run with --auto-resolve to take upstream's side." >&2
    exit 1
  fi
fi
record_marker
git commit --quiet --no-edit -m "$MERGE_MSG"

git push --force-with-lease -u origin "$SYNC_BRANCH"
git checkout "$BASE_BRANCH" >/dev/null 2>&1

TITLE="Sync from upstream Herald"
BODY="Automated sync from \`${UPSTREAM}\` (\`${UPSTREAM_BRANCH}\`), ${BEHIND} commit(s) behind. Review and merge to deploy.

Prefer **Create a merge commit** to squash, so upstream's history is kept in yours. Squash also works: the next sync starts from the commit recorded in \`${MARKER}\`."
if [ -n "$OVERRIDDEN" ]; then
  BODY="${BODY}

> [!WARNING]
> Run with \`--auto-resolve\`: where your changes and upstream's overlapped in these files, upstream's version was kept. Check them before merging.
$(echo "$OVERRIDDEN" | sed 's/^/> - `/; s/$/`/')"
fi

# Your repo, from origin. Passed to gh explicitly: gh otherwise prefers a remote
# named "upstream", which would point it at Herald itself.
REMOTE_URL="$(git remote get-url origin)"
SLUG="$(echo "$REMOTE_URL" | sed -E 's#(git@github.com:|https://github.com/)##; s#\.git$##')"

if command -v gh >/dev/null 2>&1; then
  EXISTING="$(gh pr list --repo "$SLUG" --head "$SYNC_BRANCH" --base "$BASE_BRANCH" --state open --json number -q '.[0].number' 2>/dev/null || true)"
  if [ -n "$EXISTING" ]; then
    gh pr edit "$EXISTING" --repo "$SLUG" --body "$BODY" >/dev/null
    echo "Updated existing PR #$EXISTING."
    gh pr view "$EXISTING" --repo "$SLUG" --web >/dev/null 2>&1 || true
  else
    gh pr create --repo "$SLUG" --base "$BASE_BRANCH" --head "$SYNC_BRANCH" --title "$TITLE" --body "$BODY"
  fi
else
  echo
  echo "Pushed $SYNC_BRANCH. Install the GitHub CLI (https://cli.github.com) to open PRs automatically,"
  echo "or open one here:"
  echo "  https://github.com/${SLUG}/compare/${BASE_BRANCH}...${SYNC_BRANCH}?expand=1"
fi
