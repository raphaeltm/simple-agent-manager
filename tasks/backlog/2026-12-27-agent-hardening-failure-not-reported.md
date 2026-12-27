# A failed process-hardening step is only in the agent's local log

## Problem

In standalone mode (Instant, own machine) the VM agent marks itself non-dumpable after loading its
configuration. If that call fails, start-up continues by design and logs
`Failed to mark the agent process non-dumpable` (`protectControlPlaneCredentials`,
`packages/vm-agent/main_credentials.go`); `slot-init` logs `Slot init could not mark itself
non-dumpable` (`internal/machine/slot_init.go`). Both go only to the process's own log (Instant:
the container's log output; own machine: the slot container's Docker log). They are written before
the error reporter starts, so nothing reaches the control plane (`/api/nodes/:id/errors`,
platform errors, Operations search).

## Context

Found while closing out PR #3304 (task `tasks/archive/2026-12-27-agent-process-env-hardening.md`,
idea `01MATRZ4F0CXJC1EDZR7DK17CX`). Follow-up of task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.

## Acceptance Criteria

- [ ] The failure is reported to the control plane once the error reporter is available
      (carry the result out of `loadAgentConfig`), with the node id and mode
- [ ] Start-up still continues on failure
- [ ] A test forces the failure and asserts the report
