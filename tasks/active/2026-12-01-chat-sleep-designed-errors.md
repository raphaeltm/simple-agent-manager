# Designed responses for chat Sleep edge cases

## Problem and research

The manual chat Sleep route converts only safe idleness deferrals to 409. Real claim contention, missing agent sessions, incomplete snapshots and hibernate timeouts escape to the global 500/error logger. Evidence is in the three November backlog records and idea 01M7N5WSNYB6EYQGK8BWMRH1K7.

Data flow: `useConversationActions.handleSleepConversation` → `api/session-access.sleepChatSession` → `chat-session-controls.registerChatSessionControlRoutes` → `session-sleep-execution.sleepWorkspaceSession` → snapshot claim/wait/verification → teardown. API client preserves `message`; hook renders `sleepError`.

Preflight: business-logic-change, public-surface-change, cross-component-change, docs-sync-change. No new external service, schema, auth or compute-release policy. Existing SAM checkout/output branch is already isolated; preserve its unrelated config modification. Use this task on the output branch rather than mutating main from the managed checkout.

Use typed domain errors with original internal messages, translated only by the manual chat route. Do not widen `isSafeSleepDeferral`: the scheduled retry accounting uses it. No retry budgets or compute teardown predicates change. Existing hibernate acknowledgement budget is configurable `NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS` (DEFAULT 5000ms), capture acceptance 300000ms and no-progress 120000ms; report timeouts rather than pretending a large capture completed. At the 256MiB default cap, 1MiB/s upload alone is 256s; an acknowledgement timeout is not proof of capture failure. Required retries remain bounded by the existing episode and fallback path.

## Checklist

- [x] Typed producer errors for claim/no-agent/incomplete capture/hibernate timeout
- [x] Manual-only 409/422 messages; no error-level logs for designed outcomes
- [x] Combined app real-SQL route tests: conflict, no agent, slow capture, timeout, size refusal, 200, unrelated 500
- [x] Delete each mapping separately and record red tests
- [x] Verify chat UI displays exact messages
- [x] Update API contract reference
- [x] Local quality gates and specialist review
- [ ] Staging normal 200, conflict 409, no-agent 409; VM cleanup
- [x] Archive three backlog files after completion validation (release gates remain here)
- [ ] PR idea note, green staging or coordinator-relayed waiver before merge
- [ ] Production version and ops_search_errors; then idea completion and coordinator report

## Merge constraint

Never merge on red staging health check without coordinator relay of Raphaël waiver from existing ask 01M8R81V4Q5376Y1TCTW1AQMZ6. Do not create another inbox item.

## Validation evidence

- Combined app regression initially 12/12; transport review added real nodeAgentRequest with stalled headers/body and malformed JSON control.
- All six mapping deletions fail only their cases; success and unrelated faults stay green. Removing the response-body timeout type preservation fails only the body timeout test (headers control passes).
- Existing sleep regression suites: 161/161 pass. Full workspace lint/build/typecheck pass; frozen API JSON success=true, 18,907 passed / 8 skipped / 0 failed. Final Instant follow-up API rerun is running.
- Playwright real Sleep button, all six messages at 375×667 and 1280×800: 2/2 scenarios pass; no overflow. Reviewed mobile size-refusal and desktop timeout screenshots; text wraps and is fully visible. Temporary harness uses Docker Playwright because host lacks libnspr4. No UI source change needed.
- Ready PR: https://github.com/raphaeltm/simple-agent-manager/pull/3036. Idea note posted; remains draft until shipped.
- Staging queue reserved: position 2, turn 2026-12-01T09:46:58Z (subject to early release).

- Cloud Codex review P2 found Instant hibernate deadlines were wrapped as runtime interruption. Preserve the typed timeout as the recovery error cause and classify it at sleep wait; existing recovery action/status/messages remain unchanged. Real-SQL route coverage now 18 tests, including VM/Instant 200 controls, Instant recovery-mark success/failure 409, and unrelated Instant 500. Both new mutations fail exactly corresponding cases. Cloudflare/constitution and completion reviewers PASS this follow-up and archive readiness; staging/production gates remain open.
