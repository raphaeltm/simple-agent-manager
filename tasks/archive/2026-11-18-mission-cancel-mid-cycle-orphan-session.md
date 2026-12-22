# Mission cancellation during a scheduler cycle leaves an empty active chat session

## Problem

When a mission is cancelled while the ProjectOrchestrator scheduling cycle is creating the chat
session for a task (`autoDispatchSchedulableTasks`,
`apps/api/src/durable-objects/project-orchestrator/auto-dispatch.ts`), the cycle sees the
cancelling marker and returns before claiming the task. The task is correctly cancelled and no
TaskRunner starts, but the chat session the cycle already created stays `active` with no task
bound to it and no agent. It shows as an idle session in the project chat list.

## Context

Found 2026-11-18 by SAM task `01M7PX499FF397BR3VWYTD3HQT` while confirming Codex Security PR
#2868 against main. The draft's race test `cancellation wins while an in-flight cycle is creating
its dispatch session` (adapted to main's serialized cancellation: cancel issued without awaiting,
cycle released, then cancel awaited) passed its security assertions on main (task `cancelled`,
`scheduler_state='cancelled'`, `chat_session_id` NULL, no TaskRunner) and failed only on
`getSession(...).status` being `active` instead of `stopped`. Not a security issue.

## Acceptance Criteria

- [x] An early return after `createSession` in the dispatch cycle stops the session it created
- [x] A worker test holds the cycle inside `createSession`, cancels the mission, releases the
      cycle, and asserts the session is `stopped` while the task is cancelled with no runner
- [x] When `persistMessage` rejects after `createSession`, the dispatch cycle's `catch`
      (`auto-dispatch.ts`) also stops the session it created; a worker test rejects
      `persistMessage` after `createSession` and asserts the session is `stopped`, with or without
      cancellation
- [x] Control: an uncancelled cycle still binds the session and starts the runner

## Implementation plan and findings

- [x] Reproduce cancellation while `createSession` is suspended with a deferred promise
- [x] Reproduce `persistMessage` rejection with and without cancellation
- [x] Verify the regression assertions fail on the original code (three `active` versus
      `stopped` failures; successful-dispatch control passes)
- [x] Reuse `projectDataService.stopSession` for cycle-owned sessions in awaited `finally`
- [x] Validate cleanup remains inside `ProjectOrchestrator.cycleLock` across await
- [x] Run relevant checks and local specialist reviews
- [x] Verify on the freer staging install, clean up, and document live race coverage honestly
- [x] Archive this task in the PR and document next-release verification

Trace: `ProjectOrchestrator.alarm` queues `runSchedulingCycle` on `cycleLock`;
`autoDispatchSchedulableTasks` resolves placement, creates a ProjectData session, persists the
prompt, checks the cancellation marker, claims D1 task identity, checks the marker again, and
starts TaskRunner. `cancelTrackedMission` publishes `cancelling` before queuing task retirement
on the same lock. Both marker returns and the error handler previously abandoned the session.
The cycle now retains cleanup ownership until successful TaskRunner acceptance. No happy-path
RPCs, selection changes, config, schema, dependencies, or public API changes are needed.

## Regression evidence

`mission-dispatch-session-cleanup.test.ts` drives the real scheduling alarm, D1, ProjectData,
and held real TaskRunner. Final pre-fix run collected four tests: the three cleanup cases failed
only on persisted session `status: active` instead of `stopped`; the success control passed.
Cancellation was issued without awaiting, the real `cancelling` marker was observed, then the
deferred create/message operation was released and the cycle and cancellation were drained.

## Local specialist review

All reviewers completed on 2026-12-22 against `666e2bf52`:

| Reviewer                  | Result                | Evidence                                                                                   |
| ------------------------- | --------------------- | ------------------------------------------------------------------------------------------ |
| cloudflare-specialist     | PASS                  | Cleanup awaits within `cycleLock`; ownership transfers immediately after runner acceptance |
| test-engineer             | PASS                  | Final red/green proof discriminates; real Workers persistence exercised                    |
| constitution-validator    | PASS                  | Principles II, X, XI, XIII; no new runtime tunables                                        |
| doc-sync-validator        | ADDRESSED             | Checked the completed mutex validation item; no public contract drift                      |
| task-completion-validator | PASS (implementation) | Checks A/B/C/F pass; D/E not applicable; staging and release workflow tracked in PR        |

Optional additional coverage (not missing acceptance criteria): hold the post-binding CAS,
hold the stop RPC to observe mutex retention, or reject runner start. Both cancellation exits
share the same finally; lock retention was checked by tracing the awaited promise chain.

## Verification

- Relevant Workers: three suites, ten tests collected and passed (cleanup, planning
  auto-dispatch, terminalization race).
- Changed-file ESLint and API typecheck pass.
- Broad serial lint/typecheck/test/build: 87/87 tasks pass, including API 19,308 passed
  with 8 skipped and web 5,658 passed. After syncing main, affected build/type checks
  pass (26/26 tasks), and the Workers regressions pass again (three suites, ten tests).
- Full ready CI [51015499315](https://github.com/raphaeltm/simple-agent-manager/actions/runs/51015499315)
  passed on `7237efa083245f1fe2d0cb8b6c03a4de75338094`; all seven Workers shards passed.
- Checked both staging installations and used the shorter staging2 queue. Installation-service
  job `77efcbbae78e152d2bd740e23e1feb49` deployed that exact commit successfully at
  2026-12-22 09:23:50 UTC. Standard smoke: 12 passed, one optional audit skipped. Workload-identity
  Playwright checks loaded dashboard, settings and project with zero page errors or server failures.
- Normal VM smoke used one GCP VM with omitted sizing. Mission
  `23a2fa89-d243-4318-aa1a-f5e038399330` had queued child `01MAEHMGXR70CYXSQYA2CMHZEV`
  when cancellation was issued at 09:34:37 UTC. The cancel returned 200; mission and child became
  `cancelled`, and D1 `scheduler_state` was `cancelled` with no child workspace. Its reserved
  chat `fc48c555-1be1-4f63-a748-019f82879f68` read `stopped` without manual child-session cleanup.
  The only active chat before cleanup was the fixture coordinator, bound to its task and workspace.
- The exact ProjectOrchestrator mid-create race was not observed live. This is normal
  create/cancel smoke; deterministic Workers regressions provide the race and rejection proof.
- Cleanup stopped the coordinator, verified its workspace absent, deleted the sole test node and
  temporary profile, and confirmed zero remaining owned nodes. Both fixture sessions read `stopped`.
  Auth sessions were signed out. No production deployment was run.

## After the next release

Merging does not deploy production. Watch main CI on the merge commit. After a daily release
includes the commit and the owner approves production's update on its installation service,
verify health/version and observe normal mission cancellation in the project chat list for
idle orphan active sessions. Full mission lifecycle/race reproduction belongs on staging.
Never run Deploy Production.
