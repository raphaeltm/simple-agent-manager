# A save made without the Git host needs the pushed commits on wake

Found while reviewing and testing PR #3272 (2026-12-26).

## Problem

Saving a chat's repository asks `origin` what it has published. Since PR #3272 a save no longer fails when
the Git host does not answer or refuses downloads: `writeSnapshotBundle`
(`packages/vm-agent/internal/server/session_snapshot_bundle.go`) then leaves out the commits this clone
knows were pushed to any branch, and keeps everything that is only in the workspace. Two gaps remain:

1. A normal save also carries the pushed commits of the chat's own branch. A save made without the host
   does not, so its wake must get them from the host. If the branch was deleted during the sleep and the
   host no longer serves its commits, the save cannot be put back. The save is kept and the chat says so.
   See also `2026-12-26-wake-after-the-branch-was-deleted.md`.
2. The last capture before eviction runs in a helper container with `--network none`
   (`eviction_snapshot_helper.go`). From reading the code, its repository part could not succeed for a
   repository with a remote. The change above probably covers it. **Neither the problem nor the fix has
   been reproduced there.**

A filtered clone cannot always rebuild old file contents that it never downloaded, so a save without the
host cannot simply include them.

## Acceptance criteria

- [ ] A test runs the eviction capture without a network on a clone of a real remote, filtered and full,
      and the uncommitted work comes back
- [ ] A save made without the host is recognisable, and is made again when the host answers before the
      workspace is removed; or a decision that this is not worth it
