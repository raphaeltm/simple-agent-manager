# Shorten TestStoppingAChatOnItsWayBackHoldsUpNoOther

## Problem

`TestStoppingAChatOnItsWayBackHoldsUpNoOther` (`packages/vm-agent/internal/server/session_restart_rented_test.go`)
takes about 15 s under `-race`: it sets the hanging conversation load's `LoadSessionTimeoutMs` and
`InitTimeoutMs` to 4000 and waits them out. `internal/server` is close to go test's per-package limit in CI.

## Context

Found while reviewing PR #3351 (VM agent restart restore). Not a correctness problem.

## Acceptance Criteria

- [ ] Shorter timeouts (for example 1500 ms) still stop the chat while its load hangs, and still prove
      that a stop during one chat's return holds up no other chat
- [ ] Measured under `-race` before and after; the test stays green 20 of 20
