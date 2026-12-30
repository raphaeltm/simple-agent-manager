# Orphan sweep should sleep own-machine workspaces instead of stopping them

## Problem

`sweepOrphanedWorkspaces` (`apps/api/src/scheduled/node-cleanup/workspace-phases.ts`) stops a
workspace that is still running after its task ended. On a person's own machine
(`node_class = 'user-owned'`) a node stop reaches only the chat's slot agent: the chat's other
processes keep running and the slot stays taken, and the ordinary automatic deletion it schedules is
deferred because no sleep save exists. Stop and `cleanupTaskRun` now end such workspaces by sleeping
them (`services/own-machine-workspace-stop.ts`); the sweep does not yet.

## Context

Found while fixing Stop on own machines (`tasks/active/2026-12-30-own-machine-stop-ends-chat-processes.md`).
The sweep is a cron loop. Queuing a sleep leaves the workspace `running`, so the next tick would
select it again until the sleep finishes, and a sleep that runs out of budget must not be re-queued
on every tick (rule 47).

## Acceptance Criteria

- [ ] For a running own-machine workspace with a resumable agent session, the sweep calls
      `queueOwnMachineWorkspaceSleep` and does not stop it on the node
- [ ] A workspace with a queued or exhausted sleep is not re-queued on every tick (two-sweep test)
- [ ] Without a resumable agent session the sweep keeps its stop, and the result is recorded
- [ ] Managed-VM control unchanged
