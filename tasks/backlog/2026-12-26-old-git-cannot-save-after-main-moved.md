# A devcontainer with an old git cannot save its work after the default branch moved

## Problem

When the remote default branch moved since the clone, a save first fetches its history
(`refreshSnapshotPublishedHistory` in `packages/vm-agent/internal/server/session_snapshot_bundle.go`)
with `git fetch --no-write-fetch-head`. Git 2.20.1 does not know that option, so the save fails with
``error: unknown option `no-write-fetch-head'``. The option is believed to be from git 2.29, so Debian 10
(2.20) and Ubuntu 20.04 (2.25) devcontainers are affected. Only 2.20.1 was run.

The save is reported as failed, so nothing is lost silently, but uncommitted work in such a container is
not saved.

## Context

Found in the Go review of PR #3272. The same on `main` before that PR, which fixed another reason why old
git could not save (`createSnapshotBundle`).

## Acceptance criteria

- [ ] A container with git 2.20 and one with git 2.25 save uncommitted work after the remote default branch moved
- [ ] The user's own `FETCH_HEAD` is unchanged by a save
- [ ] A test runs the save with a git that refuses the option
