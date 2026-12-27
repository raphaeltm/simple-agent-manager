# Harden the standalone agent as the first start-up step

## Problem

In standalone mode (Instant and a person's own Linux machine) the VM agent applies its process
hardening after its configuration loads (`loadAgentConfig`, `packages/vm-agent/main_credentials.go`).
Other start-up work runs before that: on an own-machine slot, `machine.ConnectSlot()` (`main.go`,
`internal/machine/slot_ports.go`). The agent that `slot-init` starts (`exec.Command`,
`internal/machine/slot_init.go`) also applies its own hardening only at that point. Hardening should
come first, so that what it covers does not depend on how long the earlier steps take.

## Context

Found while closing out PR #3304 (task `tasks/archive/2026-12-27-agent-process-env-hardening.md`,
idea `01MATRZ4F0CXJC1EDZR7DK17CX`, which holds the detail). Follow-up of task
`01MAVV8TK8V0CPJ5QWZQHB9A0N`.

## Acceptance Criteria

- [ ] The standalone agent hardens itself as the first step of `main` once the mode is known, or
      the task records why the current order is acceptable
- [ ] A test asserts the hardening is in place before configuration loads
- [ ] VM mode is unchanged
