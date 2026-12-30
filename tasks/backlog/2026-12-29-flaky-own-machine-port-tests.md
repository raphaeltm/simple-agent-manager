# Three own-machine tests in the VM agent failed once each without a cause

## Problem

During the work on PR #3367 (2026-12-29) these tests in `packages/vm-agent/internal/machine` each failed
once on a developer workspace and passed when run again. They passed in every CI run of that PR.

- `TestAMacAccountWhosePortAProgramHoldsOnIPv6IsNotGiven`
- `TestAMacPortHeldByAnotherWorkspaceIsRecordedOnBothSides`
- `TestWhatMacOSGuardsStopsNoCleanUp`

The first two bind real ports with fixed numbers (127.0.0.1 and `::1`), so another test or program
that takes the same port is the first thing to check. That is a guess: the failures were not analysed.

## Acceptance Criteria

- [ ] Each test is run at least 50 times with `-race` next to the rest of the package. The failure is
      reproduced, or the result is recorded here.
- [ ] A reproduced failure is fixed at its cause, without a retry or a longer wait.
