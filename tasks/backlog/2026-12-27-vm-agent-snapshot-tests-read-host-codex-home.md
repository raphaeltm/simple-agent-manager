# VM agent snapshot tests read the host's CODEX_HOME

## Problem

`TestSnapshotClaudeInstallDoesNotConsumeStateBudget` and
`TestSnapshotCaptureSkipsRegenerableHomeCaches` (`packages/vm-agent/internal/server/`) fail when
the machine running `go test` has `CODEX_HOME` set: the capture picks up the host's real
`$CODEX_STATE/hooks/rule-context.mjs` and `rule-scopes.json`, reports them as skipped or saved,
and the assertions fail.

## Context

Found 2026-12-27 while running the full vm-agent suite inside a SAM Codex-enabled workspace
(task `01MAV2EQAN6ZJTH6RNDRQV0WW5`). Both pass with `env -u CODEX_HOME`. CI does not set it.

## Acceptance criteria

- [ ] The snapshot tests set or clear `CODEX_HOME` themselves (`t.Setenv`) so the host cannot leak in
- [ ] The full suite passes with `CODEX_HOME` pointing at a populated directory
