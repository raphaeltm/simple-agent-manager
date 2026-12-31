# Two snapshot tests fail when the test process has CODEX_HOME set

## Problem

`TestSnapshotClaudeInstallDoesNotConsumeStateBudget`
(`packages/vm-agent/internal/server/session_snapshot_claude_install_test.go`) and
`TestSnapshotCaptureSkipsRegenerableHomeCaches`
(`packages/vm-agent/internal/server/session_snapshot_sleep_loop_test.go`) fail when the
`go test` process has `CODEX_HOME` set, and pass with `env -u CODEX_HOME`.

`externalSnapshotRootCandidates()` (`session_snapshot_archive.go`) adds `CODEX_HOME` as an
extra snapshot root through the `getenv` it is given. The two tests reach a path that reads
the real process environment rather than a test-controlled `getenv`, so a developer
workspace that sets `CODEX_HOME` (SAM workspaces do) sees an extra root the tests do not
expect. CI does not set it, so CI stays green.

## Context

The same two tests are tracked in project idea 01MB2Y56DE0NF39J9PTZZX4D74; keep one thread there.

Found on 2026-12-30 while running the vm-agent server package locally for PR #3405 (task
`tasks/active/2026-12-30-wake-double-answer-and-accept-window.md`). That PR does not touch
either test or the snapshot code.

## Acceptance Criteria

- [ ] Both tests pass with `CODEX_HOME` (and `CLAUDE_CONFIG_DIR`, `XDG_DATA_HOME`) set to
      unrelated directories in the test process.
- [ ] The tests pin the environment they depend on (`t.Setenv` or an injected `getenv`)
      instead of inheriting it.
- [ ] No other test in `internal/server` changes result when those variables are set.
