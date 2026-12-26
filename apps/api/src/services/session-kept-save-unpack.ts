/**
 * The script `recover_saved_files` puts beside a kept save's parts. It unpacks the save into a new
 * folder and changes nothing in the agent's checkout except adding Git refs and a worktree entry.
 *
 * It repeats what the VM agent's restore does with the same bundle
 * (`downloadAndRestoreWIPWithGitState` in `packages/vm-agent/internal/server/session_snapshot_wip_restore.go`):
 * the worktree commit holds every file, the index commit holds what was staged, and both sit on the
 * saved HEAD, so unpushed commits come with them. Older bundles have one ref and no staged state.
 */
import { shellQuote as quote } from '../lib/shell-quote';
import { RECOVER_SAVED_FILES_TOOL } from './session-kept-save-messages';

export interface UnpackPart {
  name: string;
  sha256: string | null;
  parts: string[];
}

function joinPart(part: UnpackPart, target: string): string {
  const check = part.sha256
    ? `printf '%s  %s\\n' ${quote(part.sha256.toLowerCase())} "$out/${target}" | sha256sum -c - >/dev/null || fail 'the ${target} copy is damaged; run ${RECOVER_SAVED_FILES_TOOL} again'\n`
    : '';
  return `(cd "$here" && cat ${part.parts.map(quote).join(' ')}) > "$out/${target}"\n${check}`;
}

/**
 * VM agents compress the home archive when the control plane offers it. The archive is a row of
 * zstd frames (`session_snapshot_home_writer.go`). `zstd` reads them all, but Node's decoder stops
 * after the first, so the script feeds it one at a time. SAM's agents need Node; few images have zstd.
 */
const DECOMPRESS_HOME = `if [ "$(od -An -tx1 -N4 "$out/home.tar" | tr -d ' \\n')" = 28b52ffd ]; then
  mv "$out/home.tar" "$out/home.tar.zst"
  if command -v zstd >/dev/null 2>&1; then
    zstd -dcq "$out/home.tar.zst" > "$out/home.tar" || fail 'the home folder files could not be decompressed'
  else
    node -e '
      const fs = require("fs"), zlib = require("zlib"), input = fs.readFileSync(process.argv[1]);
      for (let at = 0; at < input.length; ) {
        const frame = zlib.zstdDecompressSync(input.subarray(at), { info: true });
        if (!frame.engine.bytesWritten) throw new Error("no progress");
        fs.appendFileSync(process.argv[2], frame.buffer);
        at += frame.engine.bytesWritten;
      }' "$out/home.tar.zst" "$out/home.tar" 2>/dev/null ||
      fail 'the home folder files are compressed; install zstd, then run this script again'
  fi
  rm "$out/home.tar.zst"
fi
`;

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
${joinPart(input.home, 'home.tar')}${DECOMPRESS_HOME}mkdir "$out/home"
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
# Set in some hooks and shells, these would point Git at the checkout's own index and files.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
fail() { echo "Not recovered: $1" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
out="$here/sam-recovered-${input.saveId}"
refs='refs/sam/kept-saves/${input.saveId}'
drop_parts() { (cd "$here" && rm -f ${files.map(quote).join(' ')}); }
if [ -e "$out" ]; then
  drop_parts
  fail "$out already exists. Use it, or move it away and call ${RECOVER_SAVED_FILES_TOOL} again"
fi
(cd "$here" && chmod 600 ${files.map(quote).join(' ')}) || fail 'parts are missing; call ${RECOVER_SAVED_FILES_TOOL} again'
mkdir "$out"
trap 'code=$?; [ "$code" = 0 ] || { chmod -R u+rwX "$out" 2>/dev/null || true; rm -rf "$out"; git worktree prune 2>/dev/null || true; }' EXIT
${home}${wip}
drop_parts
`;
}
