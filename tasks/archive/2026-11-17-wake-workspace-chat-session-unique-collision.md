# Wake fails three times with UNIQUE constraint on workspaces.chat_session_id

## Problem

Production session `9d7a8b42-66f9-42a7-aef5-3a7a57b12f28` (task stuck-failed then woken) spent its
whole wake budget on 2026-11-16 between 14:48Z and 16:30Z: five wake claims each returned to sleep
with `Wake attempt failed; saved conversation retained: D1_ERROR: UNIQUE constraint failed:
workspaces.chat_session_id`. The snapshot ended at `recovery_attempts = 3`, "SAM spent the wake retry
budget for this sleep snapshot".

## Context

Found during task `01M7MZJJWKJYV88BSMQEGJPBXB` (provider-limit holds, idea
`01M7MMRHF3VZRKREC2XBMSC7HF`), verifying whether usage-limit rejections spend the wake budget. They
did not here: this collision is unrelated. The task had earlier been failed by the stuck-queued
watchdog at 14:20Z (idea `01M7JC0VW2GHT3JEM1P0WE064P`) while a workspace bound to the chat already
existed (`01M7JBNTEY1AZE8R714FX9JKQK`, created 14:20:17Z).

## Acceptance Criteria

- [x] Root cause of the collision identified (which writer binds the chat to a second workspace while
      the first still holds `chat_session_id`).
- [x] A wake for a chat whose previous workspace still holds the binding either releases it or
      reports a retry-class refusal; it never spends the wake budget on the collision.
- [x] Regression test through the real wake path on a real SQL engine.

## Research and implementation (2026-12-01)

- Production read-only checks at 06:23–06:25 UTC: `ops_find_anomalies` showed zero stalled wakes or snapshot failures. `ops_search_errors` with `contains=workspaces.chat_session_id`, since 2026-11-16, limit 5 returned total 0 and no further page. The full-message query initially failed; Workers Observability was unreachable, so this is not proof of no historical occurrences. The affected session story still shows its bound replacement (now deleted with strict deletion proof); its snapshot expired on November 23.
- Read cancelled task 01M58JARRQQ01A3DB9JEDA2E9G, merged PR #2377 and both idea updates. #2377 already fixed confirmed-deleted predecessors. The remaining November case is a stopped replacement; the October stopped-chat cleanup refusal is a separate outstanding issue and this PR does not claim to resolve that whole idea.
- Root writer: `task-runner/workspace-steps.ts:createAndProvisionWorkspace` passes the chat into `workspace-placement.ts:reserveWorkspacePlacement`'s INSERT; `task-runner/session-linking.ts:ensureSessionLinked` also assigns it on replay. The stuck-queued watchdog failed the November wake outside `recovery-failure-cleanup`, leaving the replacement bound. The next wake's release batch excludes that stopped replacement because its retained snapshot names an older workspace.
- Fix: guard both atomic snapshot claim/reclaim writes against a binding the existing release batch cannot move. Return retry-class `workspace_session_binding_unreleased`; no new attempts, task mutation, runtime, unbinding or terminal snapshot verdict. Once strict deletion completes, ordinary wake works. No changes to watchdog terminal verdicts or the shared resumer/expiry/budget policy (rule 58).
- Regression: real `ensureSessionRecovery` through `ensureSessionLinked` on better-sqlite3 with a UNIQUE index; stopped replacement, failed task, older snapshot; both failed and stale-waking claims. Before fix both cases reproduced the UNIQUE error. Five repeated refusals must preserve the entire snapshot row, then confirmed cleanup permits a real successful bind. Existing normal wake and confirmed-deleted/concurrent wake controls remain.

## Binding writer inventory (rule 44)

| Writer                                                                                                                       | Binding behavior / impact                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `services/workspace-placement.ts:reserveWorkspacePlacement` via TaskRunner `workspace-steps.ts` and workspace creation route | INSERT chat binding; colliding replacement allocation is now refused before claim/start. Workspace route normally allocates with null, then creates a fresh session. |
| `task-runner/session-linking.ts:ensureSessionLinked`                                                                         | UPDATE replay/repair binding; regression drives this real writer.                                                                                                    |
| `routes/workspaces/workspace-create.ts`                                                                                      | UPDATE binds newly created standalone chat; no snapshot replacement.                                                                                                 |
| `services/instant-session.ts`                                                                                                | INSERT binds a fresh Instant chat; its wakes reuse the workspace, exempt from VM replacement guard.                                                                  |
| `services/session-recovery.ts:reactivateSleepingTask`                                                                        | NULL snapshot binding or same-user/project confirmed-deleted predecessor; guard mirrors this exact eligibility.                                                      |
| `task-runner/recovery-failure-cleanup.ts`                                                                                    | NULL binding for exact failed wake; watchdog did not take this path.                                                                                                 |
| `services/session-recovery-task.ts:restorePreviousSessionBindings`                                                           | Restores original binding only if no workspace owns it.                                                                                                              |
| `services/session-recovery-handoff.ts:restoreRecoveryHandoffBindings`, `abandonRecoveryHandoff`                              | Restore original binding only if no owner exists, fenced on snapshot claim.                                                                                          |

## Implementation / release checklist

- [x] Read previous attempt and production evidence before implementation.
- [x] Reproduce collision through real wake/link path before fix.
- [x] Guard initial and stale-reclaim budget writes; retry refusal classification.
- [x] Normal and confirmed-cleanup wake controls.
- [x] Race and scope controls; focused real SQL and alarm tests.
- [x] Final full quality suite and Workers runtime validation.
- [x] Local specialist reviews.
- [x] Final task-completion validation: implementation PASS; release WARN (hold below).
- [x] Staging real VM sleep/wake, cleanup, full CI and best-effort CodeRabbit.
- [ ] Green staging workflow or explicit waiver: release gate pending (see below).
- [ ] Archive this task in PR after validation (explicit task authorization).
- [ ] Merge, monitor production deployment and read-only post-deploy signature check.

### Final writer/race validation

- Final allocation and replay-link SQL share an exact snapshot/task/project/user/attempt fence; the allocation correlates its existing task alias to add only one nonce parameter under D1's 100-bind cap. A legacy NULL attempt matches only NULL and loses when a new claim supplies a nonce.
- The missing approved-runner bootstrap also checks the same binding availability before rebuilding a claimed wake.
- Surgical removal of the final fence failed exactly the late-link and real TaskRunner final-INSERT barrier tests. A concurrent already-bound winner still converges to waking.
- Initial full quality run: 86/87 tasks passed; only API test failed, on 23 claims in two fixtures missing workspace/node tables for the new subquery. Those 48 fixture tests pass after adding the actual schema tables. Final full rerun follows.
- Local Cloudflare/security/constitution and test/docs reviewers PASS. Workers runtime caught the bind cap before staging; correlated fence fixes it, runtime rerun passed 24/24 tests.
- Related idea note posted with PR #3031. Its distinct October stopped-chat cleanup refusal remains open; do not mark the entire idea complete for this narrower November fix.

### Review follow-up: every linkage write

Codex PR review `4750400777` identified a narrower interleaving: attempt A can bind a workspace, then cleanup and attempt B can reactivate the stable task before A links the task. The task UPDATE now carries the same final attempt CAS. Snapshot workspace recording requires an exact nonce (including legacy NULL), a scoped nonterminal task owner and that task's current workspace; a refused task or snapshot write raises the existing typed authority refusal before ProjectData linkage.

The snapshot writer has one production caller, `ensureSessionLinked`, updated to pass exact string-or-NULL authority and check the returned verdict. Its existing direct helper test now records the task binding as production does and includes the required snapshot owner. Four real SQL tests pause before task/snapshot linkage for both nonce and legacy NULL attempts. They all failed on the preceding candidate (4 failed, 49 controls passed), then passed after the final fences. Focused integration/authority/TaskRunner tests: 124/124 passed. Real Cloudflare Workers rerun: 24/24 passed. SQL specialist review PASS; per-write CAS preserves authorized earlier writes and refuses stale later writes.

Full local quality before this final review follow-up: 87/87 tasks successful; API 18,886 passed, 8 skipped (1,218 files), web 5,602 passed, ProjectData 572 passed. Repeat full validation follows the final follow-up. Staging2 remains queued behind another task; no live test resources have been created.

### Final validation and live staging (2026-12-01)

- Final source: `b56b97ce1ec756d3aff07375192019aa06468895`. Full local lint/typecheck/test/build rerun passed **87/87 tasks**; API **18,890 passed, 8 skipped**, 1,218 files; web 5,602 passed; ProjectData 572 passed. Focused final linkage tests 124/124, real Workers 24/24; independent test review 87/87 with JSON success. Both specialist reviewers PASS. Codex finding `4750400777` fixed, explained and resolved; incremental review completed with no findings.
- Full ready CI [46595601856](https://github.com/raphaeltm/simple-agent-manager/actions/runs/46595601856) passed, including required Durable Object Workers. CodeRabbit requested on ready via label; automatic review explicitly skipped and trusted workflow 46594355728 failed GitHub401. No CodeRabbit findings arrived; no retrigger loop.
- Staging2 deploy [46596593211](https://github.com/raphaeltm/simple-agent-manager/actions/runs/46596593211) verified the exact source SHA and uploaded/deployed API version `a65bee54-cd97-4c7c-89c1-d5deeb0cb759` at 07:20:34 UTC. All uploads succeeded; final runner Health Check timed out. Authenticated live health returned200. The workspace CF_TOKEN fails token verification401, so direct D1/Worker API reads were unavailable; deployment output plus authenticated live API/Playwright are the recorded evidence.
- Provisioned one GCP e2-medium (2vCPU/4GB) test node `01M8R7R420Y26YAW7AZPPNMDVG`, chat `3abd9235-c7bb-46c5-bae7-5d9c74d43801`, stable task `01M8R7QXWSEP2V6Y1D3T4NXDEA`, temporary VM profile `01M8R7QXCY0CSWM9HMGD690548`. Real agent became idle after returning READY-WAKE3031. Session-scoped sleep returned200 sleeping with expiry December8. A queued follow-up woke the same task/chat from workspace `01M8R808ADNM1BVV2SWG31GAVP` into `01M8R85F824HBTJY41X9P7NBMK` on the same VM. The restored agent returned **WAKE3031-DEC01**, all original message IDs survived, session returned active, task in_progress/awaiting_followup, no task error. This validates replacement allocation/linking through the live wake path.
- Dashboard, project, settings and chat loaded through Playwright with no page errors. Screenshots inspected. Live collision was not induced: constructing a retained stopped replacement requires deliberately interrupting the watchdog/runner boundary or direct D1 writes. That race is covered by the discriminating real SQL and Workers tests; no unsupported data mutation was attempted.
- Cleanup: closed the test conversation (completed), supported node deletion returned200 and subsequent node GET404; temporary profile deleted and absent from profile list. Unrelated sleeping node `01M7M63HHAKV258FPFNC9Y04AB` remained sleeping. Only one VM was used. Lease release workflow46599427269 succeeded after cleanup; queue confirms no holder.

### Release validation refresh (2026-12-08)

- Main merged cleanly into `df92eac684a5334702c216dea63ef3fb5f66b389`; all 13 implementation/test files are unchanged from the previously validated runtime candidate. Targeted real wake suites passed 172/172; independent completion reviewer reran 124/124 (JSON success=true). A/B/C/E/F PASS, D N/A; no implementation gaps. Current-head Codex review completed clean; Sonar quality passed with zero new issues.
- Full current-head CI [48051416420](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48051416420) passed including required Durable Object Workers; smoke48051416424 passed.
- Staging2 [48068234879](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48068234879) passed every applicable job, including final Health Check and all 12 smoke tests, on exact `df92eac684a5334702c216dea63ef3fb5f66b389`. The previous health-check hold is cleared without a waiver. At13:48UTC authenticated health returned200 healthy; retained chat and messages returned200 and still contained WAKE3031-DEC01. The test conversation remains stopped after its deliberate completion. The real VM sleep/wake and cleanup evidence above still applies: no runtime changes since that test and no additional VM was created for this refresh.
- Completion validation now permits the requested pre-merge archive move. Production merge/deployment and read-only signature search since actual deployment remain explicitly pending release checks; archiving does not mark the SAM task complete. Related idea remains open for its separate October refusal case.
