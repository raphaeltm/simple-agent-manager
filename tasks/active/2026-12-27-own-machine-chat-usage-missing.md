# Chats on a person's own machine never show memory and CPU usage

## Problem

The Nodes page draws memory and CPU per chat. For chats on a person's own machine it can only say
"No usage recorded yet", and the machine total stays at 0, marked "partial".

Found by reading the code, not reproduced on a machine:

- Slots start with `CONTAINER_MODE=false` (`packages/vm-agent/internal/machine/slots.go`), so
  `resourceHistoryContainerResolver` returns nil and `resolveCgroupPath`
  (`packages/vm-agent/internal/resourcehistory/collector.go`) fails. Every sample is marked
  unsupported, and `apps/api/src/services/workspace-resource-rollup.ts` skips those.
- The machine heartbeat (`packages/vm-agent/internal/machine/run.go`) sends no `workspaceMemory`.

The machine does send its overall `memoryPercent` and `cpuLoadAvg1`, which the card does not use
for its total.

## Context

Found on 2026-12-27 while fact-checking the blog post about adding a Mac (#3320). By the code it
affects Linux machines people add too.

## Acceptance Criteria

- [ ] Reproduced on a real own machine, Mac and Linux
- [ ] The card shows real usage per chat, or says plainly that it is not measured on this machine
- [ ] The machine total does not read as 0 GB when the machine reports its own memory use
- [ ] A test drives the change from the machine's samples or heartbeat to what the card shows
