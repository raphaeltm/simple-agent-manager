#!/usr/bin/env bash
# Restart SAM's git history in the same GitHub repository: one new root commit with main's
# current tree becomes `main`, and the old `main` stays reachable under an archive tag so existing
# permalinks keep working. Runbook: docs/guides/history-restart.md.
#
# Usage:
#   fresh-root-cutover.sh plan            [options]   read-only: what would happen, open PRs
#   fresh-root-cutover.sh run --confirm-rewrite-main=<repo> [options]
#   fresh-root-cutover.sh ruleset-open    [options]   let repository admins bypass main's ruleset
#   fresh-root-cutover.sh ruleset-restore [options]   put the saved ruleset back exactly
#
# Options:
#   --remote <name>        git remote of the repository (default: origin)
#   --repo <owner/name>    GitHub repository (default: raphaeltm/simple-agent-manager)
#   --archive-tag <name>   archive tag for the old main (default: archive/pre-fresh-root-YYYY-MM)
#   --state-dir <dir>      where the PR list and ruleset backup are written (default: .tmp/fresh-root)
#   --no-github            skip every GitHub API step (CI check, PR list, release, rulesets):
#                          for rehearsals against a plain git remote
#   --skip-ci-check        do not require main's own CI run to have succeeded
#
# `run` refuses unless --confirm-rewrite-main names the repository it rewrites. It never deletes
# anything: old main stays under the archive tag, old CalVer tags keep naming old commits.
#
# Exit codes: 0 done, 2 usage, 3 a precondition failed (nothing was changed).
set -euo pipefail

REMOTE=origin
REPO=raphaeltm/simple-agent-manager
ARCHIVE_TAG=""
STATE_DIR=.tmp/fresh-root
GITHUB=1
CI_CHECK=1
CONFIRM=""
# The ruleset that protects main (deletion, non_fast_forward, required status checks).
RULESET_NAME="${FRESH_ROOT_RULESET_NAME:-Main}"
# Repository role "admin" in GitHub's ruleset bypass actors.
ADMIN_ROLE_ID=5
CALVER='^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[0-9]+)?$'

usage() {
  sed -n '2,25p' "$0" >&2
  exit 2
}
fail() {
  echo "fresh-root-cutover: $*" >&2
  exit 3
}

COMMAND="${1:-}"
[ -n "$COMMAND" ] || usage
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --remote) REMOTE="${2:?}"; shift 2 ;;
    --repo) REPO="${2:?}"; shift 2 ;;
    --archive-tag) ARCHIVE_TAG="${2:?}"; shift 2 ;;
    --state-dir) STATE_DIR="${2:?}"; shift 2 ;;
    --no-github) GITHUB=0; shift ;;
    --skip-ci-check) CI_CHECK=0; shift ;;
    --confirm-rewrite-main=*) CONFIRM="${1#*=}"; shift ;;
    -h | --help) usage ;;
    *) echo "Unknown option: $1" >&2; usage ;;
  esac
done
TODAY="${FRESH_ROOT_DATE:-$(date -u +%Y.%m.%d)}"
[ -n "$ARCHIVE_TAG" ] || ARCHIVE_TAG="archive/pre-fresh-root-$(echo "$TODAY" | cut -c1-7 | tr . -)"
git check-ref-format "refs/tags/$ARCHIVE_TAG" || fail "invalid archive tag name: $ARCHIVE_TAG"
mkdir -p "$STATE_DIR"

# Exactly one ruleset of that name, or nothing is changed.
ruleset_id() {
  local ids
  ids=$(gh api "repos/$REPO/rulesets" --jq '.[] | [.name, (.id | tostring)] | @tsv' |
    awk -F '\t' -v name="$RULESET_NAME" '$1 == name { print $2 }')
  [ "$(printf '%s\n' "$ids" | grep -c .)" = 1 ] || fail "expected exactly one ruleset named $RULESET_NAME, found: ${ids:-none}"
  printf '%s\n' "$ids"
}

case "$COMMAND" in
  ruleset-open)
    [ "$GITHUB" = 1 ] || fail "ruleset-open needs GitHub"
    id=$(ruleset_id)
    backup="$STATE_DIR/ruleset-$id.json"
    [ -e "$backup" ] && fail "$backup exists: restore it first (ruleset-restore)"
    gh api "repos/$REPO/rulesets/$id" >"$backup"
    jq --argjson role "$ADMIN_ROLE_ID" '{name, target, enforcement, conditions, rules,
        bypass_actors: ((.bypass_actors // []) + [{actor_id: $role, actor_type: "RepositoryRole", bypass_mode: "always"}])}' \
      "$backup" | gh api --method PUT "repos/$REPO/rulesets/$id" --input - >/dev/null
    echo "Ruleset $RULESET_NAME ($id): repository admins may now bypass it. Saved: $backup"
    echo "Restore it as soon as the push is done: $0 ruleset-restore --repo $REPO --state-dir $STATE_DIR"
    exit 0
    ;;
  ruleset-restore)
    [ "$GITHUB" = 1 ] || fail "ruleset-restore needs GitHub"
    id=$(ruleset_id)
    backup="$STATE_DIR/ruleset-$id.json"
    [ -e "$backup" ] || fail "no saved ruleset at $backup"
    jq '{name, target, enforcement, conditions, rules, bypass_actors: (.bypass_actors // [])}' "$backup" |
      gh api --method PUT "repos/$REPO/rulesets/$id" --input - >/dev/null
    rm -f -- "$backup"
    echo "Ruleset $RULESET_NAME ($id) restored."
    gh api "repos/$REPO/rules/branches/main" --jq '[.[].type] | join(", ")'
    exit 0
    ;;
  plan | run) ;;
  *) usage ;;
esac

# The remote that gets rewritten must be the repository named and confirmed.
if [ "$GITHUB" = 1 ]; then
  url=$(git remote get-url "$REMOTE")
  case "$url" in
    "https://github.com/$REPO" | "https://github.com/$REPO.git" | "git@github.com:$REPO" | "git@github.com:$REPO.git") ;;
    *) fail "remote $REMOTE is $url, not github.com/$REPO" ;;
  esac
fi

# --- What would change ---
git fetch --quiet --no-tags "$REMOTE" "+refs/heads/main:refs/remotes/$REMOTE/main"
git fetch --quiet --tags "$REMOTE"
OLD_MAIN=$(git rev-parse "refs/remotes/$REMOTE/main^{commit}")
TREE=$(git rev-parse "$OLD_MAIN^{tree}")
ROOTS=$(git rev-list --max-parents=0 "$OLD_MAIN" | wc -l | tr -d ' ')
COMMITS=$(git rev-list --count "$OLD_MAIN")
LATEST_TAG=$(git tag --list 'v*' | grep -E "$CALVER" | sort -t. -k1,1 -k2,2n -k3,3n -k4,4n | tail -n 1 || true)
NEW_TAG="v$TODAY"
suffix=0
while git rev-parse -q --verify "refs/tags/$NEW_TAG" >/dev/null; do
  suffix=$((suffix + 1))
  NEW_TAG="v$TODAY.$suffix"
done

echo "Repository:        $REPO (remote $REMOTE)"
echo "Current main:      $OLD_MAIN ($COMMITS commits, $ROOTS root(s))"
echo "Main tree:         $TREE"
echo "Archive tag:       $ARCHIVE_TAG -> $OLD_MAIN"
echo "Latest release:    ${LATEST_TAG:-none}"
echo "New release tag:   $NEW_TAG on the new root"

# The VM agent release must not depend on history, or every node rotates once (rule 54/74).
if git show "$OLD_MAIN:scripts/deploy/resolve-vm-agent-release.sh" 2>/dev/null | grep -q 'rev-list -1'; then
  fail "main still derives the VM agent release from git history (resolve-vm-agent-release.sh); merge the content-hash release identity first"
fi

PR_FILE="$STATE_DIR/open-prs.tsv"
if [ "$GITHUB" = 1 ]; then
  if [ "$CI_CHECK" = 1 ]; then
    green=$(gh api "repos/$REPO/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$OLD_MAIN&status=success&per_page=1" --jq '.total_count')
    [ "${green:-0}" -ge 1 ] || fail "main $OLD_MAIN has no successful CI run; the new root repeats its tree, so wait for green"
  fi
  # Base and head SHAs let an agent re-create each PR on the new root: apply
  # `git diff <merge-base(base, head)> <head>` onto the new main.
  gh pr list --repo "$REPO" --state open --limit 200 \
    --json number,title,headRefName,headRefOid,baseRefName,isDraft,author \
    --jq '.[] | [.number, .baseRefName, .headRefName, .headRefOid, (.isDraft | tostring), .author.login, .title] | @tsv' |
    # Titles are untrusted text: no terminal control characters reach the screen or the file.
    tr -d '\000-\010\013-\037\177' >"$PR_FILE.tmp"
  : >"$PR_FILE"
  printf 'number\tbase_ref\tbase_sha\thead_ref\thead_sha\tdraft\tauthor\ttitle\n' >>"$PR_FILE"
  while IFS=$'\t' read -r number base_ref head_ref head_sha draft author title; do
    base_sha=$(gh api "repos/$REPO/compare/$base_ref...$head_sha" --jq '.merge_base_commit.sha' 2>/dev/null || echo unknown)
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$number" "$base_ref" "$base_sha" "$head_ref" "$head_sha" "$draft" "$author" "$title" >>"$PR_FILE"
  done <"$PR_FILE.tmp"
  rm -f -- "$PR_FILE.tmp"
  echo
  echo "Open pull requests (saved to $PR_FILE):"
  column -t -s $'\t' "$PR_FILE" || cat "$PR_FILE"
fi

if [ "$COMMAND" = plan ]; then
  echo
  echo "Plan only: nothing was changed. To run: $0 run --confirm-rewrite-main=$REPO"
  exit 0
fi

# --- The cut-over ---
[ "$CONFIRM" = "$REPO" ] || fail "refusing to rewrite main: pass --confirm-rewrite-main=$REPO"
STAGE="before any change"
# Whatever happens from here, say where it stopped and what is still open.
on_exit() {
  local code=$?
  if [ "$code" != 0 ]; then
    echo "fresh-root-cutover: stopped $STAGE (exit $code)." >&2
    [ "$STAGE" = "after replacing main" ] &&
      echo "main is already replaced; tag and release the new root by hand ($NEW_TAG on ${ROOT:-?})." >&2
  fi
  if ls "$STATE_DIR"/ruleset-*.json >/dev/null 2>&1; then
    echo "The ruleset is still open: $0 ruleset-restore --repo $REPO --state-dir $STATE_DIR" >&2
  fi
}
trap on_exit EXIT
existing=$(git ls-remote --tags "$REMOTE" "refs/tags/$ARCHIVE_TAG^{}" | cut -f1)
[ -z "$existing" ] || [ "$existing" = "$OLD_MAIN" ] || fail "archive tag $ARCHIVE_TAG already names $existing"

# 1. Archive the old main first, so it is reachable before anything is rewritten.
if [ -z "$existing" ]; then
  git tag -a -f "$ARCHIVE_TAG" "$OLD_MAIN" -m "SAM main before the git history restart on $TODAY"
  git push --quiet "$REMOTE" "refs/tags/$ARCHIVE_TAG"
fi
echo "Archived old main: $ARCHIVE_TAG -> $OLD_MAIN"
STAGE="after archiving, before replacing main"

# 2. One root commit with exactly the old main's tree.
ROOT=$(git commit-tree "$TREE" -m "SAM: new history from $TODAY

The previous history is kept under the tag $ARCHIVE_TAG ($OLD_MAIN).
This commit's tree is identical to that commit's tree.")
[ "$(git rev-parse "$ROOT^{tree}")" = "$TREE" ] || fail "new root tree differs"

# 3. Replace main, only if it has not moved since it was read.
git push --quiet --force-with-lease="refs/heads/main:$OLD_MAIN" "$REMOTE" "$ROOT:refs/heads/main" ||
  fail "push refused: open the ruleset first ($0 ruleset-open) or main moved (re-run plan)"
echo "New main: $ROOT"
STAGE="after replacing main"

# 4. The latest release, re-tagged on the new root: installations find a release on the new main
#    at once (their owners approve crossing the replaced history once), and the next daily
#    release is an ordinary forward release from it.
git tag -a "$NEW_TAG" "$ROOT" -m "Release $NEW_TAG (first release of the new history; previous: ${LATEST_TAG:-none} in $ARCHIVE_TAG)"
git push --quiet "$REMOTE" "refs/tags/$NEW_TAG"
if [ "$GITHUB" = 1 ]; then
  gh release create "$NEW_TAG" --repo "$REPO" --verify-tag --latest --title "$NEW_TAG" \
    --notes "First release after SAM's git history was restarted. Same code as ${LATEST_TAG:-the previous release} and newer main commits up to \`$OLD_MAIN\`; the previous history is kept under the tag \`$ARCHIVE_TAG\`. Installation services ask their owner to approve this update once."
fi
echo "Released $NEW_TAG at $ROOT"
STAGE="done"

echo
echo "Done. Next: restore the ruleset, then have agents re-create the PRs listed in $PR_FILE."
