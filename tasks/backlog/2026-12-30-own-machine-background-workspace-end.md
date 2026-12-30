# Background paths that end an own-machine workspace should free its slot

## Problem

Stop on an own machine now sleeps the chat (`services/own-machine-workspace-stop.ts`, PR #3408), so
the machine ends the chat's processes, keeps its files and frees the slot. Background paths that end
a running own-machine workspace still use the ordinary node stop and mark the workspace `stopped`.
On an own machine that stop ends only the agent sessions. The slot stays taken. The automatic
deletion is deferred for want of a sleep save, and finally dead-lettered. The person sees a stopped
chat; **Delete** on its workspace ends it and frees the slot.

Paths found by review on 2026-12-30:

- `cleanupTaskRun` (`services/task-runner.ts`): cancelled tasks, stuck-task sweep, failure cleanup,
  SAM's stop of a subtask;
- `cleanupOnFailure` in `durable-objects/task-runner/state-machine.ts` (calls `stopWorkspaceOnNode`
  directly);
- the orphan sweep (`scheduled/node-cleanup/workspace-phases.ts`, `sweepOrphanedWorkspaces`);
- ProjectData timeouts that mark a workspace `stopped`: `conversation-timeout.ts`,
  `idle-cleanup.ts`, the workspace idle timeout in `index.ts`, and dead-target reconciliation
  (`reconciliation-dead-target.ts`).

## Why a first attempt was dropped from #3408

Queuing an ordinary sleep from `cleanupTaskRun` made a cancelled task worse:

- the agent was no longer stopped at once;
- the orphan sweep took the workspace after its 10-minute grace, while the queued sleep waited for
  the 15-minute idle interval (`sleepLifecycleOwnsTerminalTaskWorkspaceSql` covers only
  `completed` and `failed`);
- a failed chat (`failSession` before `cleanupTaskRun`) can never finish a sleep
  (`assertProjectDataSleepAllowed`);
- `queueWorkspaceSessionSleep` returns success when `scheduleSessionSnapshotSleep` wrote nothing
  (for example `terminal_failed`).

## Acceptance Criteria

- [ ] Each path above either sleeps the workspace now (ending the agent turn first) or, when
      nothing ran in it, requests the explicit deletion a person's Delete uses. No path leaves a
      running own-machine workspace `stopped` with its slot taken, except a case named here with
      what the person sees.
- [ ] The orphan sweep and the sleep agree on who owns a cancelled task's workspace.
- [ ] Tests run each real path, then the real sweeps with an injected clock, on real SQL, with a
      rented-VM control per path.
