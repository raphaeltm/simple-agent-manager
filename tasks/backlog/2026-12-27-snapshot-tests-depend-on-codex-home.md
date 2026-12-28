# Snapshot tests fail when CODEX_HOME is set in the test environment

## Problem

Three vm-agent tests fail when the process running `go test` has `CODEX_HOME` set, which is the case inside SAM workspaces:

- `TestSnapshotClaudeInstallDoesNotConsumeStateBudget/container` (`internal/server/session_snapshot_claude_install_test.go`)
- `TestSnapshotCaptureSkipsRegenerableHomeCaches` (`internal/server/session_snapshot_sleep_loop_test.go`)
- `TestHibernateDegradesForLinksToOutsideDataInBothRuntimes`: the running agent's own SQLite, WAL and transcript files show up as extra degradation entries

The capture collects state roots beyond `HOME`: `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `opencode` under `XDG_DATA_HOME` (`externalSnapshotRootCandidates` in `packages/vm-agent/internal/server/session_snapshot_archive.go`). The tests replace `HOME` with a fixture but leave the other roots pointing at the real environment, so the host's Codex files (`$CODEX_STATE/hooks/rule-context.mjs`, `rule-scopes.json`) are saved or skipped along with the fixture. Existing archive tests already isolate `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `XDG_DATA_HOME`.

## Context

The first two were found on 2026-12-27 while running `go test ./...` in `packages/vm-agent` from a SAM workspace. They fail on `origin/main` (105e9d3ce) and pass with `env -u CODEX_HOME`. CI does not set `CODEX_HOME`, so CI is green. Also seen in task `01MAV2EQAN6ZJTH6RNDRQV0WW5` and in PR #3319.

The third was found during PR #3141 validation (2026-12-15); the suite passed with the three variables removed from the test process.

Two more backlog files for this cause were merged into this one on 2026-12-28 (`2026-12-27-snapshot-tests-read-host-codex-home`, `2026-12-15-snapshot-test-ambient-state-roots`).

## Acceptance Criteria

- [ ] All three tests isolate `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `XDG_DATA_HOME` themselves, using the pattern the archive tests already have, so they pass with and without them in the caller's environment
- [ ] `go test ./internal/server/` passes inside a SAM workspace with `CODEX_HOME` set, and with it pointing at a populated directory
- [ ] Harmless external roots are configured in the fixture to prove they do not reach the expected output; no test reads or changes an agent's live state
- [ ] The intentional external-link and oversize-artifact cases still fail when their behavior is broken
