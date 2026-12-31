# ACP tests: executable fixtures fail with "text file busy"

## Problem

`TestStartLocalProcessResolvesCommandFromRuntimePath` (`packages/vm-agent/internal/acp/process_test.go`)
sometimes fails with `fork/exec …/sam-acp-path-fixture: text file busy`. It failed the VM Agent
Integration job on a PR branch that does not touch the test or `internal/acp`.

## Root cause

The test runs in parallel with other tests in the package. It writes a shell script fixture and then
runs it. If a sibling test forks a child process while the fixture's write descriptor is still open,
the child inherits that descriptor and holds it until the child calls exec. Linux refuses to run a
file that any process has open for writing, so running the fixture in that window fails with
ETXTBSY. Every test in the package that writes and then runs an executable fixture has the same
exposure.

## Fix chosen

Remove the cause rather than retry. `writeExecFixture` (`internal/acp/exec_fixture_test.go`) writes
the fixture while holding `syscall.ForkLock` for reading. Go takes that lock for writing around every
fork (`syscall/forkpipe2.go`, `acquireForkLock`), so no process started by the test binary can
inherit the write descriptor. Every executable fixture write in `internal/acp` tests (mode 0700 or
0755) goes through the helper.

## Checklist

- [x] Reproduce on unchanged main: `go test ./internal/acp -run 'TestStartLocalProcess' -count=400 -parallel 32` gave 23 failures out of 400, all "text file busy"
- [x] Add `writeExecFixture` and route every executable fixture write in `internal/acp` tests through it (`os.WriteFile` with mode 0700 or 0755, and `writeOpenCodeFixtureFile`)
- [x] Same stress command after the fix: 0 failures in five runs
- [x] Discrimination: with the lock removed from the helper, three runs gave 22, 17 and 18 failures; with it restored, 0, 0 and 0
- [x] `go vet ./internal/acp` and `gofmt -l internal/acp` clean; `go test ./internal/acp` passes
- [ ] Draft PR, CI green, coordinator's yes on the exact head before merge

## Out of scope

Test packages `internal/server` and `internal/bootstrap` also write executable fixtures next to
parallel tests. No failure has been observed there. Tracked in
`tasks/backlog/2026-12-31-vm-agent-exec-fixture-fork-race-other-packages.md`.

## Acceptance criteria

- [x] The stress command above reports 0 "text file busy" failures with the fix and fails without it
- [x] No product code changes (test files only)
