# VM agent server tests do not compile for macOS

## Problem

`GOOS=darwin go vet ./internal/server/` (from `packages/vm-agent`) fails:
`internal/server/timeout_diagnostics_test.go:36`: an `int64` is used where the macOS `syscall.Statfs_t`
field is a `uint32`. The test file builds only on Linux, so the server package's tests cannot be
compiled for own Macs.

## Context

Found 2026-12-28 by the task-completion validator for `sam/own-linux-local-ai-route` (task
01MAYW18NF7ZF7V5STWH8G0PEF). Predates that change.

## Acceptance Criteria

- [ ] `GOOS=darwin go vet ./internal/server/` passes (convert per platform, or build-tag the test)
- [ ] Linux behaviour of the test unchanged
