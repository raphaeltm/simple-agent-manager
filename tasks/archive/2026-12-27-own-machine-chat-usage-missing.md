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

- [x] Seen on a real own machine and measured there after the fix: a rented M2 Mac on staging. Linux is measured with
      real Docker in the CI job `vm-agent-integration` (`usage_live_test.go:measuresUsage`)
- [x] The card shows real usage per chat, or says plainly that it is not measured on this machine
- [x] The machine total does not read as 0 GB when the machine reports its own memory use
- [x] A test drives the change from the machine's samples or heartbeat to what the card shows

## What was done

- The machine's service measures each chat (`packages/vm-agent/internal/machine/usage.go`): the chat's containers on
  Linux, the processes of the chat's own user on a Mac. Its heartbeat carries memory for each chat, and a chat's agent asks
  the service for its own figures, for the history in the chat (`RESOURCE_USAGE_URL`).
- The Nodes page says "no reading yet" where nothing was measured, instead of 0.
- `tests/fixtures/own-machine-heartbeat-v1.json` is written by the Go test and read by the API and web tests.
- On the Mac: SAM's memory matched the sums of the Mac's own `ps`; processor use was 0.59 cores in SAM and 0.62 by the
  Mac's counters.

## Known limits

- A Mac counts memory that several processes share once for each process, so a chat reads a little high.
- SAM also subtracts these figures from the machine's own use when it decides whether another chat fits
  (`measuredHostOverheadMb`), never more than a chat reserved. A chat that reads high can so make a Mac look a little
  emptier than it is.
- Chats that already run when the machine updates get no history until they start again.
