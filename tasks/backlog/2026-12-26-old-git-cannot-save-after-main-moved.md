# An old git saves only what is on disk after the default branch moved

## Problem

When the remote default branch moved since the clone, a save first fetches its history
(`refreshSnapshotPublishedHistory` in `packages/vm-agent/internal/server/session_snapshot_bundle.go`)
with `git fetch --no-write-fetch-head`. Git 2.20.1 does not know that option. The option is believed to be
from git 2.29, so Debian 10 (2.20) and Ubuntu 20.04 (2.25) devcontainers are affected.

On `main` before PR #3272 the save failed. Since that PR, `writeSnapshotBundle` then saves from what is on
disk (run with git 2.20.1 in the Go review). That save can be bigger than needed, or need the pushed
commits of the branch on wake, although the Git host was fine.

## Acceptance criteria

- [ ] A container with git 2.20 and one with git 2.25 make a normal save after the remote default branch moved
- [ ] The user's own `FETCH_HEAD` is unchanged by a save
- [ ] A test runs the save with a git that refuses the option
