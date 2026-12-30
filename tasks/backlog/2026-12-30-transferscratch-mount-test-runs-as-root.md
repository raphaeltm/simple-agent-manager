# Run the transferscratch bind-mount test where it can mount

## Problem

`TestMountedArchiveProtected` (`packages/vm-agent/internal/transferscratch/scratch_linux_test.go`)
calls `t.Skipf` when its bind mount fails. CI runs `internal/transferscratch` only in the
unprivileged VM Agent test step, where `syscall.Mount` returns `operation not permitted`, and the
"network namespace tests as root" step does not include that package. So the test most likely
always skips on the hosted runner, and the protection of a mounted archive is not tested in CI.

## Context

Found by the go-specialist review of the SonarCloud block-mode PR on 2026-12-30, while moving the
test into a Linux-only file so the package vets for darwin. The skip predates that move. Not
confirmed from a CI log yet: check the VM Agent Test job's `-v` output for
`TestMountedArchiveProtected` and `SKIP` first.

## Acceptance Criteria

- [ ] A CI log shows whether the test skips today.
- [ ] If it skips: `internal/transferscratch` runs in the root test step, and the test fails
      instead of skipping when `SAM_REQUIRE_ROOT_TESTS` is set.
- [ ] A CI run shows the test passing, not skipped.
