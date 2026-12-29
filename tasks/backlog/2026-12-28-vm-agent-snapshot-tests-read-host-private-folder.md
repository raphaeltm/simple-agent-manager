# VM agent snapshot tests read the host's `/workspaces/.private` folder

## Problem

Three VM agent tests fail when they run in a SAM workspace whose chat has an attached file:

- `TestHibernateSessionSnapshotPreservesHomeWhenWIPRejected`
  (`packages/vm-agent/internal/server/session_snapshot_budget_regression_test.go`)
- `TestSnapshotClaudeInstallDoesNotConsumeStateBudget`
  (`packages/vm-agent/internal/server/session_snapshot_claude_install_test.go`)
- `TestSnapshotCaptureSkipsRegenerableHomeCaches`
  (`packages/vm-agent/internal/server/session_snapshot_sleep_loop_test.go`)

They capture a snapshot without pointing `snapshotAttachmentsDir` at a temporary folder, so the
capture also reads the real `/workspaces/.private`. A file there is reported in `manifest.leftOut`
as "did not fit in the save" or saved under `.sam-snapshot-roots/attachments/`, and the tests
assert on the exact left-out or saved list.

`newSleepRoundTrip` in `session_snapshot_home_tiers_test.go` already replaces
`snapshotAttachmentsDir` with a temporary folder. These three tests do not use it.

## Context

Found on 2026-12-28 while running `go test -race ./internal/server/` in a SAM workspace for
`tasks/archive/2026-12-28-sleep-save-size-admin-setting.md`. The chat had one attached image
(about 850 KB) in `/workspaces/.private`. CI has no such folder, so the tests pass there.

The same three tests fail the same way on unmodified `main` (`b8b3c5354`) checked out in a scratch
worktree in that workspace, so the failure does not come from that task's changes.

## Acceptance criteria

- [ ] Every test that captures a snapshot sets `snapshotAttachmentsDir` to a temporary folder,
      through one shared helper.
- [ ] `go test ./internal/server/` passes with a file present in `/workspaces/.private`.
