# Snapshot tests fail when CODEX_HOME is set in the test environment

## Problem

Two vm-agent tests fail when the process running `go test` has `CODEX_HOME` set, which is the case inside SAM workspaces:

- `TestSnapshotClaudeInstallDoesNotConsumeStateBudget/container` (`internal/server/session_snapshot_claude_install_test.go`)
- `TestSnapshotCaptureSkipsRegenerableHomeCaches` (`internal/server/session_snapshot_sleep_loop_test.go`)

The container-runtime case picks up the host's Codex hook files (`$CODEX_STATE/hooks/rule-context.mjs`, `rule-scopes.json`) and saves or skips them, so its result differs from the local runtime's.

## Context

Found on 2026-12-27 while running `go test ./...` in `packages/vm-agent` from a SAM workspace. The same two tests fail on `origin/main` (105e9d3ce) and pass with `env -u CODEX_HOME`. CI does not set `CODEX_HOME`, so CI is green. Also seen in task `01MAV2EQAN6ZJTH6RNDRQV0WW5` (a second backlog file for it was merged into this one).

## Acceptance Criteria

- [ ] Both tests set or clear `CODEX_HOME` (and any related variable) themselves, so they pass with and without it in the caller's environment
- [ ] `go test ./internal/server/` passes inside a SAM workspace with `CODEX_HOME` set, and with it pointing at a populated directory
