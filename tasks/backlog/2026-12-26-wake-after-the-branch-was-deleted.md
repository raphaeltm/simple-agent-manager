# A wake does not put uncommitted work back when the chat's remote branch was deleted

Found in the test review of PR #3272 (2026-12-26). The same on `main`, on VM and Instant workspaces.

## Problem

The chat's branch tracks `origin/<branch>`. When that branch is deleted while the chat sleeps, for example
by GitHub's "delete branch on merge", `ensureSnapshotUpstreamAvailable`
(`packages/vm-agent/internal/server/session_snapshot_git_state.go`) cannot fetch it and the restore stops.
`HEAD` is at the saved commit by then, but staged and unstaged work is not written back.

The repository is reported as not restored, so the control plane keeps the save. **Not checked:** that
`recover_saved_files` brings the work back in this case.

## Acceptance criteria

- [ ] A wake after the remote branch was deleted puts committed, staged, unstaged and untracked work back
- [ ] The branch ends up without an upstream, or the chat says that the upstream is gone
- [ ] Tests on both runtimes delete the branch during the sleep
