#!/usr/bin/env bash

# Resolve the immutable VM-agent release identity for a deployment.
#
# The release is a content hash of the VM-agent's BUILD INPUTS at the deploy
# commit: identical agent source gives an identical release, on any machine and
# from any clone, including a depth-1 clone. It is neither the deployment commit
# nor any other commit ID.
#
# Keying it on the deployment commit rotated VM_AGENT_REQUIRED_VERSION on every
# deploy, and `isNodeAgentVersionCompatible` compares it for exact equality, so
# every running node became ineligible for reuse several times a day. The next
# version used "the last commit that changed the build inputs", which needed full
# history in every build and would still rotate the whole fleet on a history
# rewrite with no code change. Content is the condition; a commit was a proxy
# (.claude/rules/74-proxy-signals-must-match-the-condition.md).
#
# BUILD_DATE is baked into the binary through ldflags, so a release whose bytes
# must be reproducible cannot take a date from anything the release ignores, or
# two deploys of identical agent source would produce different bytes under one
# immutable key and publish-vm-agent-artifacts.sh would fail closed. Content has
# no date, so the build date is the literal `unknown`, which the agent already
# reports when unset and the web UI already hides. It was display-only.
#
# Emits GITHUB_OUTPUT-shaped lines on stdout:
#   release=<40 lowercase hex content hash>
#   build_date=unknown

set -euo pipefail

DEPLOY_SHA="${1:?deploy sha is required}"
AGENT_SOURCE_PATH="${VM_AGENT_SOURCE_PATH:-packages/vm-agent}"

# Bump when the manifest format changes, so a new format can never reproduce an
# identity that an older format assigned to different content.
MANIFEST_FORMAT='sam-vm-agent-release-v1'

# Paths under the agent that CANNOT change the compiled binary. Excluding them is
# the difference between "the agent changed" and "something inside its directory
# changed": `packages/vm-agent/.claude/rules/` holds this repo's own agent rules,
# and `.claude/rules/02` MANDATES a rule update on every bug fix, so without this
# exclusion a vm-agent bug fix rotates the release twice, and a docs-only commit
# rotates it for nothing. Commit df8e03ee7 touched only
# `packages/vm-agent/.claude/rules/54-vm-agent-rollout-compatibility.md` and would
# have evicted the entire node pool.
#
# This list EXCLUDES rather than includes on purpose. An unrecognised new file
# type then rotates the release (wasteful but safe), whereas an include-list
# would silently serve a stale binary under a current version.
#
# `_test.go` files are never linked into a non-test build; that is a Go language
# guarantee, not a convention. The exclusions assume none of these paths is
# `//go:embed`-ed into the binary, which a contract test enforces.
AGENT_SOURCE_EXCLUDES=(
  ":(exclude)$AGENT_SOURCE_PATH/.claude"
  ":(exclude)$AGENT_SOURCE_PATH/AGENTS.md"
  ":(exclude)$AGENT_SOURCE_PATH/**/*_test.go"
  ":(exclude)$AGENT_SOURCE_PATH/*_test.go"
)

fail() {
  echo "::error::resolve-vm-agent-release: $*" >&2
  exit 1
}

commit="$(git rev-parse --verify --quiet "$DEPLOY_SHA^{commit}")" \
  || fail "$DEPLOY_SHA is not a commit in this repository"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
manifest="$work/manifest"
entries="$work/entries"

# The manifest lists every build input's mode, object ID and path, read from
# the commit's tree by diffing it against the empty tree. diff-tree is used rather
# than ls-tree because it honours the same `:(exclude)` pathspec magic the
# exclusions above are written in. It reads trees only, so a shallow or
# `blob:none` clone gives the same answer as a full one.
#
# Plumbing ignores diff config (order files, renames, abbreviation); the one setting
# that reaches its output is core.quotePath, which changes how a non-ASCII path is
# printed. -z prints paths raw. Hashing from stdin applies no autocrlf or attribute
# filters.
empty_tree="$(git hash-object -t tree --stdin </dev/null)"
git diff-tree -r -z \
  "$empty_tree" "$commit" -- "$AGENT_SOURCE_PATH" "${AGENT_SOURCE_EXCLUDES[@]}" >"$entries" \
  || fail "could not read the $AGENT_SOURCE_PATH tree of $commit"

# A missing tree, a wrong source path or an empty listing must abort: falling back
# to a commit SHA would restore the per-deploy rotation this script removes.
[[ -s "$entries" ]] || fail "$commit has no $AGENT_SOURCE_PATH build inputs"

printf '%s\n' "$MANIFEST_FORMAT" >"$manifest"
cat "$entries" >>"$manifest"

release="$(git hash-object --stdin <"$manifest")"
if ! printf '%s' "$release" | grep -Eq '^[0-9a-f]{40}$'; then
  fail "resolved release is not 40 lowercase hex characters"
fi

printf 'release=%s\n' "$release"
printf 'build_date=unknown\n'
