# Two VM agent tests that fail at random

## Problem

CI run 53140578053 on main (commit 6390280d0, a notes-only merge) failed twice in "VM Agent Test",
on a different test each time. A red main blocks the daily release.

- `TestMcpExposePort_WithoutAScannerThePortIsTried`: `no server: got Listening:true, want Listening:false`
- `TestAQueuedStartPutsNoTurnOnRecordWhileItsAgentStarts/plain_start_(control)`:
  `TempDir RemoveAll cleanup: unlinkat .../sessions: directory not empty`, with no failed assertion

Scope: test files only. Raphaël approved this on 2027-01-01. Ideas 01MAZ5SGHKG5T67M9KNCS0TBPH and
01MB8Q5VVRZS89BK37T76NNXH0.

## Findings

1. **Port test.** It closed its own server and then expected nothing to answer on that port. The port
   is free from that moment. In 5 of 5 tries the system gave a just-closed port to another `:0`
   listener (after 2,588 to 31,333 listeners), and `workspacePortAnswers` then truthfully said true.
2. **Turn test.** The start is still under way when the test ends. The cleanup stops the host, and the
   stop returns before the start's own goroutine has noticed. That goroutine then ends the turn on
   record: `selectAgentForInitialPrompt` → `rememberTurnEnded` → `writeRememberedSession`. In 18 of 20
   runs with only a log line added, this write came after the stop had taken the host away, and 2 of those 20 failed with
   CI's error. Only the plain start has a turn on record to end, so only that subtest failed.
   The product is right to write the record then: on a rented VM its folder stays.

## Changes

- [x] `mcp_tools_test.go`: `reserveClosedPort` binds a port without listening on it. It refuses
      connections, and no other test can be given it. The test then listens on the same port for the
      "running server" case, so all three cases stay covered.
- [x] `session_restart_rented_test.go`: the cleanup in `startAgent` removes the chats and calls
      `beginEndingAgents` after stopping the hosts. That call waits for a record being written (it takes
      `rememberedSessionsMu`), and later writes are refused by the product's own rules. Every test that
      uses `startAgent` gets this.
- [x] `accepted_turn_on_record_test.go`: two tests hold that same lock while they send a request. They
      now release it also when the request fails the test, or the new cleanup would hang.

Waiting for the start's goroutine itself was not possible from test files: nothing in the product
tracks it. Waiting for the record writer and closing it removes the cause all the same.

## Proof (rule 62; temporary source overlays, not committed)

| Forced order                                                                 | Before         | After                                                                                          |
| ---------------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------- |
| Another listener takes the closed port                                       | fails 10 of 10 | the port was never given out in 10 runs of 200,000 listeners, and could not be taken by number |
| The record write lands after the folder was emptied and before it is removed | fails 20 of 20 | the cleanup waits for the write; passes 20 of 20                                               |

The tests still catch the real faults. With the fault put into the product code, each fails 10 of 10:

- a port that refuses connections is reported as listening
- SAM's own port is reported as listening
- a queued start puts its turn on record while its agent starts

## Acceptance criteria

- [x] Each cause forced, failing every time without the fix
- [x] No retry, longer sleep, skip or ignored cleanup error
- [x] Both tests still fail on the real faults
- [x] Repeated race runs pass: the port test 250 times, the turn test 90 times, and all 64 tests that
      use the changed helper 5 times each. No failure, skip or data race. Tests behind the
      `integration` build tag need Docker and run in CI only.
- [x] Only test files and this note change
