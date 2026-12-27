# A save made without the Git host can need the pushed commits on wake

Found while reviewing and testing PR #3272 (2026-12-26).

## Problem

Saving a chat's repository asks `origin` what it has published. Since PR #3272 a save no longer fails when
that goes wrong: `writeSnapshotBundle` (`packages/vm-agent/internal/server/session_snapshot_bundle.go`)
makes the same bundle from what is on disk. Four gaps remain:

1. In a filtered clone, old file contents that were never downloaded can be missing for that bundle. The
   save then also leaves out every commit that `refs/remotes/origin/*` says was pushed, on any branch, and
   its wake must get those from the host. If the branch was deleted during the sleep and the host no longer
   serves its commits, or if `origin` pushes to a different repository (`pushurl`), the save cannot be put
   back. The save is kept and the chat says so. The save is not marked as one of this kind.
   The same goes for a branch that was already deleted when the save was made, while
   `refs/remotes/origin/*` still lists it (security review, 2026-12-27; reproduced with git alone).
   GitHub did serve commits by ID from four merged pull requests whose branch was deleted. Not checked:
   a branch that never had a pull request, and GitLab.com.
   See also `2026-12-26-wake-after-the-branch-was-deleted.md`.
2. The last capture before eviction runs in a helper container with `--network none`
   (`eviction_snapshot_helper.go`). From reading the code, its repository part could not succeed for a
   repository with a remote. The change above probably covers it. **Neither the problem nor the fix has
   been reproduced there.**
3. A host that accepts requests and never answers costs a minute each time the bundle is made, and a save
   that does not fit is made up to four times.
4. The save from disk trusts the cached `origin/HEAD`. If the default branch was force-pushed to a new
   history and the host dropped the old one, the wake cannot find the commit the save builds on. The Go
   review reproduced this on both runtimes with a host that failed during that sleep. On `main` before the
   PR, that save failed.

## Acceptance criteria

- [ ] A test runs the eviction capture without a network on a clone of a real remote, filtered and full,
      and the uncommitted work comes back
- [ ] A save that needs pushed commits is recognisable, and is made again when the host answers before the
      workspace is removed; or a decision that this is not worth it
