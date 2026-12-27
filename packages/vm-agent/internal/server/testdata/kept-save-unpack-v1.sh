#!/bin/sh
# Unpacks a save SAM kept because a wake could not restore it. Run it from the repository checkout.
set -eu
umask 077
# Set in some hooks and shells, these would point Git at the checkout's own index and files.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
fail() { echo "Not recovered: $1" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
out="$here/sam-recovered-KEPTSAVEFIXTURE"
refs='refs/sam/kept-saves/KEPTSAVEFIXTURE'
drop_parts() { (cd "$here" && rm -f 'sam-kept-KEPTSAVEFIXTURE-home.tar.0000' 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0000' 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0001'); }
if [ -e "$out" ]; then
  drop_parts
  fail "$out already exists. Use it, or move it away and call recover_saved_files again"
fi
(cd "$here" && chmod 600 'sam-kept-KEPTSAVEFIXTURE-home.tar.0000' 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0000' 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0001') || fail 'parts are missing; call recover_saved_files again'
mkdir "$out"
trap 'code=$?; [ "$code" = 0 ] || { chmod -R u+rwX "$out" 2>/dev/null || true; rm -rf "$out"; git worktree prune 2>/dev/null || true; }' EXIT

(cd "$here" && cat 'sam-kept-KEPTSAVEFIXTURE-home.tar.0000') > "$out/home.tar"
if [ "$(od -An -tx1 -N4 "$out/home.tar" | tr -d ' \n')" = 28b52ffd ]; then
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
mkdir "$out/home"
tar --no-same-owner --no-same-permissions -C "$out/home" -xf "$out/home.tar"
rm "$out/home.tar"
echo "Home folder files: $out/home"

(cd "$here" && cat 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0000' 'sam-kept-KEPTSAVEFIXTURE-changes.bundle.0001') > "$out/changes.bundle"
repo=$(git rev-parse --show-toplevel) || fail 'run this from inside the repository checkout'
# The bundle builds on published commits; fetch any this checkout does not have yet.
LC_ALL=C sed -n '/^$/q;s/^-\([0-9a-f]\{40,64\}\).*/\1/p' "$out/changes.bundle" | while read -r commit; do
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
base=''
[ -n "$base" ] || base=$(git -C "$repo" rev-parse "$files^")
git -C "$repo" -c core.hooksPath=/dev/null worktree add --quiet --detach "$out/repository" "$base"
git -C "$out/repository" read-tree --reset -u "$files"
if [ -n "$staged" ]; then git -C "$out/repository" read-tree "$staged"; else git -C "$out/repository" read-tree HEAD; fi
echo "Repository as it was saved, with its uncommitted changes: $out/repository"
echo "  Saved commit: $base"

drop_parts
