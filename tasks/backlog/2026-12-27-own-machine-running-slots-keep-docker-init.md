# Own-machine slots that were already running keep Docker's init until they restart

## Problem

PR #3304 starts own-machine slot containers through the agent's own init (`slot-init`,
`packages/vm-agent/internal/machine/slot_init.go`) instead of Docker's `--init`. Slot settling
(`settleSlot` in `internal/machine/slots.go`) leaves a running container alone, so a slot that was
already running when the machine's agent updated keeps the old start-up until it next starts, and
keeps its old agent process too, so it also lacks the child-environment filtering from #3304 until
then.

## Context

Found while closing out PR #3304 (task `tasks/archive/2026-12-27-agent-process-env-hardening.md`,
idea `01MATRZ4F0CXJC1EDZR7DK17CX`). Follow-up of task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.

## Acceptance Criteria

- [ ] Decide whether an idle slot (no running agent session) is recreated with the new start-up
      after an agent update, and implement that, or record why waiting for the next start is enough
- [ ] A busy slot is never recreated under a running session
- [ ] A test drives a slot that was created with the old arguments through the settle path
