# VM agent: TestANumberWhoseEntryStaysGoesToNoOtherChat fails under load

## Problem

`TestANumberWhoseEntryStaysGoesToNoOtherChat` (`packages/vm-agent/internal/machine/accounts_access_test.go`)
failed 3 times in a row when run alone on `origin/main` 628c42f24 in a SAM workspace container on
2026-12-29, while other `go test` runs of the same package were loading that container. Other machine
tests failed now and then in the same conditions. The full package passed when the container was
otherwise idle (`ok ... 131.4s`, then `175.0s`).

## Context

- Found while working on PR #3371 (own Mac account clear).
- CI on `main` passes it: the latest successful `main` CI run checked (52587562795) has `VM Agent Test`
  green.
- On 2026-12-30 01:15Z the same test passed alone on `origin/main` 628c42f24 and on the PR branch, with
  the container mostly idle.
- So the difference is load, not the code or the container. Not yet known which wait in the test or in
  the code under test is too short under load: the kill's empty looks (`emptyLooks`, `killPause`), the
  retry spacing the test moves with `timePasses`, or a context timeout in the slot manager's remove.
  The failure message was not kept.

## Acceptance Criteria

- [ ] Reproduce under load (for example two `go test -count=1 ./internal/machine/` runs at once) and keep the failure output
- [ ] Name the wait that runs out, and make the test independent of machine speed (a controlled clock or a deferred step), not a longer sleep
- [ ] The test passes 20 times in a row under the same load
