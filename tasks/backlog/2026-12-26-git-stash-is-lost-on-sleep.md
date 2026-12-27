# Git stashes are lost when a chat sleeps

## Problem

A chat that sleeps and wakes loses its `git stash` entries. The save's Git bundle holds the current
branch, the files on disk and the staged files (`createContainerWIPBundleWithGitState` in
`packages/vm-agent/internal/server/session_snapshot_container_wip.go`, `createWIPBundleWithGitState` for
Instant), but not `refs/stash` or its reflog. Neither the agent nor the person is told. The same holds for
commits on other local branches that were never pushed.

## Context

Found on 2026-12-26 while finishing PR #3272. It is on `main` for both runtimes and does not depend on how
the workspace was cloned.

## Acceptance criteria

- [ ] Stash entries come back after a sleep and wake, in order, on VM and Instant, or the agent is told
      that they were not saved
- [ ] Commits on other local branches that were never pushed are treated the same way
- [ ] A stash that does not fit is left out and reported like other files (#3288)
- [ ] Older agents still restore a save that has the extra refs
- [ ] `recover_saved_files` handles them too
