/**
 * The script `recover_saved_files` puts beside a kept save's parts. It unpacks the save into a new
 * folder and changes nothing in the agent's checkout except adding Git refs and a worktree entry.
 *
 * It repeats what the VM agent's restore does with the same bundle
 * (`downloadAndRestoreWIPWithGitState` in `packages/vm-agent/internal/server/session_snapshot_wip_restore.go`):
 * the worktree commit holds every file, the index commit holds what was staged, and both sit on the
 * saved HEAD, so unpushed commits come with them. Older bundles have one ref and no staged state.
 */

export interface UnpackPart {
  name: string;
  sha256: string | null;
  parts: string[];
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function joinPart(part: UnpackPart, target: string): string {
  const check = part.sha256
    ? `printf '%s  %s\\n' ${quote(part.sha256.toLowerCase())} "$out/${target}" | sha256sum -c - >/dev/null || fail 'the ${target} copy is damaged; run ${'recover_saved_files'} again'\n`
    : '';
  return `(cd "$here" && cat ${part.parts.map(quote).join(' ')}) > "$out/${target}"\n${check}`;
}

export function buildUnpackScript(input: {
  saveId: string;
  baseCommit: string | null;
  home: UnpackPart | null;
  wip: UnpackPart | null;
}): string {
  if (!/^[A-Za-z0-9]+$/.test(input.saveId)) throw new Error('Unexpected save ID');
  const base =
    input.baseCommit && /^[0-9a-fA-F]{40,64}$/.test(input.baseCommit) ? input.baseCommit : '';
  const files = [...(input.home?.parts ?? []), ...(input.wip?.parts ?? [])];
  const home = input.home
    ? `
${joinPart(input.home, 'home.tar')}mkdir "$out/home"
tar --no-same-owner --no-same-permissions -C "$out/home" -xf "$out/home.tar"
rm "$out/home.tar"
echo "Home folder files: $out/home"
`
    : '';
  const wip = input.wip
    ? `
${joinPart(input.wip, 'changes.bundle')}repo=$(git rev-parse --show-toplevel) || fail 'run this from inside the repository checkout'
# The bundle builds on published commits; fetch any this checkout does not have yet.
LC_ALL=C sed -n '/^$/q;s/^-\\([0-9a-f]\\{40,64\\}\\).*/\\1/p' "$out/changes.bundle" | while read -r commit; do
  git -C "$repo" cat-file -e "$commit^{commit}" 2>/dev/null ||
    git -C "$repo" fetch --no-tags origin "$commit" ||
    git -C "$repo" fetch --no-tags origin '+refs/heads/*:refs/remotes/origin/*' ||
    fail "could not fetch commit $commit, which the saved changes build on"
done
git -C "$repo" fetch --no-tags "$out/changes.bundle" "+refs/sam/session-snapshot/*:$refs/*"
rm "$out/changes.bundle"
files=$(git -C "$repo" for-each-ref --format='%(refname)' "$refs/" | grep '/worktree$' || true)
staged=$(git -C "$repo" for-each-ref --format='%(refname)' "$refs/" | grep '/index$' || true)
[ -n "$files" ] || files=$(git -C "$repo" for-each-ref --count=1 --format='%(refname)' "$refs/")
[ -n "$files" ] || fail 'the saved changes contain no Git ref'
base='${base}'
[ -n "$base" ] || base=$(git -C "$repo" rev-parse "$files^")
git -C "$repo" -c core.hooksPath=/dev/null worktree add --quiet --detach "$out/repository" "$base"
git -C "$out/repository" read-tree --reset -u "$files"
if [ -n "$staged" ]; then git -C "$out/repository" read-tree "$staged"; else git -C "$out/repository" read-tree HEAD; fi
echo "Repository as it was saved, with its uncommitted changes: $out/repository"
echo "  Saved commit: $base"
`
    : '';
  return `#!/bin/sh
# Unpacks a save SAM kept because a wake could not restore it. Run it from the repository checkout.
set -eu
umask 077
fail() { echo "Not recovered: $1" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
out="$here/sam-recovered-${input.saveId}"
refs='refs/sam/kept-saves/${input.saveId}'
[ ! -e "$out" ] || fail "$out already exists. Use it, or move it away and run this again"
mkdir "$out"
trap 'code=$?; [ "$code" = 0 ] || { rm -rf "$out"; git worktree prune 2>/dev/null || true; }' EXIT
${home}${wip}
(cd "$here" && rm -f ${files.map(quote).join(' ')})
`;
}
