# Snapshot tests read the developer's CODEX_HOME

## Problem

Two VM agent tests fail when `CODEX_HOME` is set in the environment that runs `go test`, as it is in
SAM workspaces:

- `TestSnapshotClaudeInstallDoesNotConsumeStateBudget/container`
- `TestSnapshotCaptureSkipsRegenerableHomeCaches`

The snapshot capture resolves the Codex state directory from the test process's environment, so files
in the developer's real Codex home (`hooks/rule-context.mjs`, `hooks/rule-scopes.json`) appear in the
captured home and the size and layout assertions fail. With `CODEX_HOME` unset both pass.

## Context

Found 2026-12-28 while running `go test ./...` in `packages/vm-agent` from a SAM workspace (task
01MAZ6XP1ND2393HN2B7GKEY84, PR #3338). CI does not set `CODEX_HOME`, so CI is green.

## Acceptance Criteria

- [ ] The snapshot tests set or clear `CODEX_HOME` (and any other harness home variable they read)
      with `t.Setenv`, so the host environment cannot change their result
- [ ] `CODEX_HOME=/some/real/dir go test ./internal/server/ -run Snapshot` passes
