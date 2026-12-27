# Narrow the start-up window before the agent hardens itself

## Problem

The standalone VM agent clears its control-plane variables and marks itself non-dumpable only after
`config.Load()` returns (`loadAgentConfig`, `packages/vm-agent/main_credentials.go`). From process
start until then the process is dumpable and its start-up environment readable to processes of the
same user. On a Linux own-machine slot, `machine.ConnectSlot()` runs first (`main.go`) and can wait
up to `metadataBlockTimeout` (30 s, `internal/machine/slot_ports.go`) for the metadata network to be
blocked. A fresh slot should have no workspace process running yet, but nothing asserts that.
`slot-init` hardens itself first, yet the agent it starts (`exec.Command`,
`internal/machine/slot_init.go`) begins dumpable again until its own `loadAgentConfig` runs.

## Context

Found while closing out PR #3304 (task `tasks/archive/2026-12-27-agent-process-env-hardening.md`,
idea `01MATRZ4F0CXJC1EDZR7DK17CX`). Follow-up of task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.

## Acceptance Criteria

- [ ] Mark the process non-dumpable as the first step of `main` when the mode is known to be
      standalone, or record why the remaining window is acceptable
- [ ] A test asserts the process is non-dumpable before configuration loads
- [ ] VM mode is unchanged
