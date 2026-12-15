# Explicit sleep teardown is cancelled when the client disconnects

## Problem

`POST /api/projects/:id/sessions/:sessionId/sleep` (`apps/api/src/routes/chat-session-controls.ts`)
awaits `sleepWorkspaceSession()` inside the request, including `completeSleepTeardown()`
(`apps/api/src/services/session-sleep-teardown.ts`). `ensureProjectDataSleeping()` marks the chat
sleeping, which the UI shows as "Session sleeping", before the VM stop and the D1 finalization. If the
browser closes or navigates away in that gap, the Workers runtime cancels the request and the
teardown stops partway. The durable `stopping` claim is then finished by the session-sleep sweep,
about 12 minutes later. Until then the workspace keeps running and a queued wake message waits.

## Context

Found on 2026-12-10 during staging verification of PR #3102 (chat `7f64d9ec`, workspace
`01M9FFK7YZT2BBXSZA27FJEAVR`). The Playwright harness closed the browser as soon as "Session sleeping"
appeared. Logs: `snapshot_verify` succeeded at 08:08:17, the VM logged "SessionHost stopped" at
08:08:20, no teardown-phase log followed, and `session_sleep_sweep.dispatched_completed status=slept`
arrived at 08:20:58. Pre-existing: the teardown path was not changed by #3102.

## Acceptance Criteria

- [x] Teardown after the point of no return finishes even if the client disconnects (for example,
      continue it in `ctx.waitUntil` once `stopping` is durable, or have the sweep pick up a
      `stopping` claim sooner than the full idle cadence)
- [x] A test drives the sleep route, aborts the request after ProjectData is sleeping, and asserts the
      session reaches `sleeping` without waiting a full sweep interval
- [x] The UI does not report "Session sleeping" before the runtime stop is committed, or labels the
      intermediate state honestly

## Research and Implementation

- [x] Trace real route → sleep service → stopping claim → runtime stop → D1 finalization.
- [x] Execute the same service in NodeLifecycle with DO-owned waitUntil, preserving designed refusals across RPC.
- [x] Enable durable_object_io_tasks_prevent_eviction (January compatibility date predates its default).
- [x] Publish ProjectData sleeping only after runtime stop acknowledgment; the existing stopping claim fences queued prompts.
- [x] Keep configurable NODE_AGENT_REQUEST_TIMEOUT_MS (DEFAULT 30000ms) for explicit stop; automatic/Instant background callers retain NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS (DEFAULT 5000ms).
- [x] Exercise combined real route, real NodeLifecycle method and real SQL for VM/Instant; hold stop, abort after ProjectData sleeps, finalize beyond HTTP's 30s grace without a sweep.
- [x] Prove retention discriminating: removing DO waitUntil produces 500 instead of 200 in exactly both disconnect cases; restore green.
- [x] Specialist reviews: cloudflare-specialist/test-engineer and task-completion/constitution/doc-sync pass; AST comparison verifies behavior-neutral file-size extractions.
- [x] Finish full quality checks: root lint/typecheck/build pass; 40 other root test tasks pass; final full API JSON success:true, 19,190 passed, 8 skipped, 0 failed.
- [ ] Staging: real VM Sleep, disconnect immediately at sleeping announcement, verify finalization, wake and cleanup to zero staging VMs.
- [x] Archive in PR after completion validation.
- [ ] Merge, monitor production deploy and smoke health/version only.

The Node regression models Workers invocation cancellation at the D1 binding boundary because aborting a Node Request alone cannot cancel JavaScript. Live staging remains the proof of platform disconnect semantics. No new timeout or deadline was introduced; snapshot/episode policies, retries, transcript retention and warm-node policy are unchanged.

References: Cloudflare DurableObjectState waitUntil and durable_object_io_tasks_prevent_eviction documentation; rules 43, 62; existing startup-sleep ownership pattern.

Validation evidence: 71 focused tests pass and 88 real Workers tests pass (chat Sleep RPC plus NodeLifecycle). Root lint 23/23 tasks and typecheck 38/38 tasks passed before behavior-neutral extraction; final affected checks run again. Removing DO retention made both disconnect cases fail during D1 finalization. The new RPC serializes AppError JSON details explicitly because Cloudflare RPC's type excludes unknown-valued records.

CI follow-up: source extraction exposed five existing style findings, fixed without changing warm-pool behavior; all88 Workers tests pass again. Security audit verified three baseline digest replacements refer to exact previously reviewed rule/path/match/secret bytes at shifted lines; no classification, ownership or expiry changed. Clean candidate scan:49reviewed,0new.

CI caught and corrected a pre-stop authority regression: delaying the ProjectData mutation also delayed its failed-chat/successor refusal. A read-only preflight now reuses the canonical D1 stopping-claim predicate and validates the chat binding/status before physical stop, while the guarded sleeping publication remains after acknowledgement. The existing actual unexpected-recovery writer test failed with one successor stop on the prior candidate and now passes with zero. Instant startup Workers26, combined integration105 and unit44 pass. Test fixtures now return real workspace bindings instead of status-only sessions.

Live staging caught an explicit-stop budget regression before merge: the new request adapter initially selected the five-second background budget, while explicit VM stop previously used the thirty-second interactive budget. Restored the existing interactive resolver. A real route/node-agent transport regression covers both a successful six-second stop and a permanently stalled stop bounded at thirty seconds; both discriminate against the incorrect five-second getter. The first test VM was deleted through the API and staging returned to zero VMs before the corrected deployment. Final live verification evidence is recorded in PR #3136.
