# Memory prediction in shadow mode

## Problem

SAM reserves memory for a workspace from a declared request, not from what the task will use.
Offline work on past tasks suggests a simple predictor could choose better requests, but it was
measured once on one month of history. Shadow mode records predictions when a task is dispatched
and changes nothing else. Comparing them later with the peak the task really used gives a fresh
test set every month. Raphaël approved this on 2026-12-24.

## Constraints

- Shadow only: the request, reservation, placement, node choice and everything a user sees stay
  exactly as they are. A prediction never blocks or slows dispatch, and a failure means no row
  plus one structured log line.
- An admin kill switch in the typed settings registry, on by default. No new environment variable.
- No prompt text in the prediction table.
- Each predictor stores its full distribution over <1, 1-2, 2-4, 4-8 and 8+ GB, because a request
  is not a peak: a policy such as "80% sure it fits" needs the whole distribution. The row also
  records the memory request the task was really dispatched with.
- At most one D1 write per dispatch, and rows expire (configurable).

## Research findings

- Every VM dispatch path (`routes/tasks/run.ts`, MCP `dispatch_task` and orchestration retry, /sam
  dispatch and retry, `project-orchestrator/auto-dispatch.ts`, `services/submit-vm-task.ts`) goes
  through `startTaskRunnerDO()` to `TaskRunner.start()`. `start()` commits state and the first alarm
  in one transaction and reaches its `initialized` branch exactly once per task, so a
  `ctx.waitUntil` there covers every caller after the decision is final.
- `TaskRunner.reactivate()` falls back to `start()` when a slept task has no stored state. That is a
  wake, not a dispatch, and must not write a prediction (`recoveryAttemptId`,
  `resumeSnapshotChatSessionId`).
- The runner's `config` already has the title, the description and `resolvedReservation.memoryMb`.
  It has no parent task ID, so that comes from `tasks.parent_task_id`.
- Instant (cf-container) tasks do not use the TaskRunner, get no memory reservation and are not
  placed on a VM. Out of scope: there is no request to compare a prediction with.
- Actual label: `max(memory_working_set_peak_bytes)` over all of a task's rows in
  `workspace_resource_summaries` (indexed by `task_id`). Summaries are kept 180 days.
- `idx_tasks_project_created_at` bounds "this project's recent tasks". The window must be cut before
  filtering to finished tasks, or a project full of drafts is scanned without a bound.
- Settings: `operations-telemetry-defaults.ts` holds integer tunables with ranges and a resolver that
  never throws; `switchDefinition` gives a switch that fails closed on an invalid stored value.
- Retention: `scheduled/operations-telemetry-retention.ts` runs daily, one isolated purge per store.
- A table that shrinks between deploys must be listed in
  `scripts/deploy/d1-migration-churning-tables.ts`, or a purge during a deploy blocks it.
- The rule reference is the hand rules measured offline (light words 2 GB, subtask or heavy words
  8 GB, else 4 GB). They map to buckets 1-2, 4-8 and 2-4.

## Checklist

- [x] Migration and Drizzle table `task_memory_predictions`: one row per task and predictor, five
      probabilities, subtask flag, requested memory and its source, sample count, time. No text.
- [x] Predictor interface plus `rules-v1` and `project-history-v1`.
- [x] Recorder: kill switch, deadline, one read round trip, one multi-row insert, no throw.
- [x] Call it from `TaskRunner.start()` in `waitUntil`; skip wakes.
- [x] Settings: switch, retention days, deadline. The history window is part of `project-history-v1`,
      not a setting, so that stored rows stay comparable.
- [x] Daily retention purge, and the churning-table entry.
- [x] Superadmin scorecard endpoint: predicted against actual, per predictor.
- [x] Docs: admin settings guide, API reference.
- [x] Backlog task for the trained text model.
- [x] Tests through the real TaskRunner (Workers pool) and a real SQL engine.

## Acceptance criteria

- [x] Starting a task through the real TaskRunner writes one row per predictor, with a distribution
      that sums to 1 and the memory request the task was dispatched with.
- [x] A predictor that throws, a failing D1 read or write, and a deadline each leave dispatch
      unchanged, write no row for the failed part and log one structured line.
- [x] Turning the switch off stops the rows.
- [x] The runner's stored state (config, reservation, placement snapshot) and its alarm are the same
      with the feature on, off and failing.
- [x] A wake writes nothing.
- [x] The table has no column that can hold prompt text.
- [x] The scorecard uses the maximum working-set peak across all of a task's workspaces, and only
      finished tasks.
- [ ] On staging, a real dispatched task has its prediction rows.

## Implementation notes

- The task file ships in the feature branch: `main` refuses direct pushes (required check).
- Dispatch path proof: `apps/api/tests/workers/memory-prediction-shadow.test.ts` dispatches through MCP
  `dispatch_task` and the real TaskRunner, and compares the task row and the runner's stored config
  before and after, with the feature on, off, failing and hanging.
- Local reviews (2026-12-24) found no critical or high issues. Fixed from them: draft ideas could crowd
  out the history window, the history window was a setting, and the tests did not prove that dispatch
  does not wait, that the real task text reaches the rules, or that the largest peak is used.
- Each guard was removed once and its test went red: switch, wake skip, write after the deadline,
  distribution check, project scope, finished-only, largest peak across workspaces (recorder and
  scorecard), superadmin.

## References

- Rules 31, 47, 53, 60, 62, 65, 81; `.claude/rules/07-env-and-urls.md` ("Dynamic runtime settings")
