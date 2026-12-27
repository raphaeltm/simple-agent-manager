# Session snapshot tests read the host's CODEX_HOME

## Problem

`TestSnapshotClaudeInstallDoesNotConsumeStateBudget` and `TestSnapshotCaptureSkipsRegenerableHomeCaches`
in `packages/vm-agent/internal/server` fail when the machine running the tests has `CODEX_HOME` set.
The snapshot capture follows that variable to the real Codex state directory, so files from the
developer's own environment (for example `$CODEX_STATE/hooks/rule-context.mjs`) appear in the
captured home and the size-threshold and saved-entry assertions fail.

## Context

Found on 2026-12-27 while running `go test -race ./internal/server` inside a SAM workspace for PR #3319.
With `env -u CODEX_HOME` both tests pass. CI does not set the variable, so CI is green.

## Acceptance Criteria

- [ ] The tests set or clear `CODEX_HOME` (and any similar state variables the capture reads) with `t.Setenv`
- [ ] Both tests pass with `CODEX_HOME` pointing at a populated directory
