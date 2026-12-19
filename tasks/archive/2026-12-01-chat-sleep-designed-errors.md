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
- [x] Staging normal 200, conflict 409, no-agent 409; VM cleanup
- [x] Archive three backlog files after completion validation (release gates remain here)
- [x] PR idea note, green staging or coordinator-relayed waiver before merge
- [x] Production version and ops_search_errors; then idea completion and coordinator report

## Merge constraint

Never merge on red staging health check without coordinator relay of Raphaël waiver from existing ask 01M8R81V4Q5376Y1TCTW1AQMZ6. Do not create another inbox item.

## Validation evidence

- Combined app regression initially 12/12; transport review added real nodeAgentRequest with stalled headers/body and malformed JSON control.
- All six mapping deletions fail only their cases; success and unrelated faults stay green. Removing the response-body timeout type preservation fails only the body timeout test (headers control passes).
- Existing sleep regression suites: 161/161 pass. Full workspace lint/build/typecheck pass; frozen API JSON success=true, 18,907 passed / 8 skipped / 0 failed. Final candidate full CI and Instant follow-up coverage passed; current focused rerun passed 18 route cases and 217 sleep regressions.
- Playwright real Sleep button, all six messages at 375×667 and 1280×800: 2/2 scenarios pass; no overflow. Reviewed mobile size-refusal and desktop timeout screenshots; text wraps and is fully visible. Temporary harness uses Docker Playwright because host lacks libnspr4. No UI source change needed.
- Merged PR: https://github.com/raphaeltm/simple-agent-manager/pull/3036. Idea note posted; completed after production shipping on December 8.
- Original queue reservation was superseded by the completed December 8 deployment and lease release below.

- Cloud Codex review P2 found Instant hibernate deadlines were wrapped as runtime interruption. Preserve the typed timeout as the recovery error cause and classify it at sleep wait; existing recovery action/status/messages remain unchanged. Real-SQL route coverage now 18 tests, including VM/Instant 200 controls, Instant recovery-mark success/failure 409, and unrelated Instant 500. Both new mutations fail exactly corresponding cases. Cloudflare/constitution and completion reviewers PASS this follow-up and archive readiness; staging/production gates completed with the release evidence below.

## Final release evidence — 2026-12-08

- Retained live feature evidence: VM sleep HTTP 200 on December 2; claim-conflict and no-agent HTTP 409 on December 1. Fixtures were deleted and independently verified absent. Sleep route/service and node-agent code had an empty diff from live-tested `0865d8d7e43ba1be0bd7e9675abbcbac4fa9ea0d` to final PR head `d9b0f2815a08e80a1cab80d4e59f453bb449ce99`.
- Final head full CI `48058689766` and smoke `48058689602` passed. Specialist review findings addressed; Cloud Codex thread resolved and follow-up had no findings. CodeRabbit explicitly skipped; best-effort gate concluded without retriggering.
- Exact-head staging workflow [48094335602](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48094335602) passed deploy and smoke. Cloudflare version `65cc5b24-814b-4f8c-a5ad-22acb5b8ac11` at 100% carried the full final-head annotation. Health HTTP 200; authenticated browser dashboard → project card → overview → settings passed with no console/page or server errors; sign-out HTTP 200.
- Persisted staging observability noise check passed (one-hour window). Workers telemetry was unavailable (403); no telemetry coverage claimed.
- Staging lease release `48099057044` passed; holder absence independently confirmed and next task notified. No remaining verification fixtures.
- PR #3036 merged as `2777122b1bbe3558b2c97abbba65a098273d8066`. Automatic production [48111878170](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48111878170) actually deployed successor `9bb56237775d64d2f7d7ff4a504e21e41d7fd071` (ahead 3, behind 0 from this merge). Deployment and success-marker jobs passed at 17:08:45 UTC; container rollout completed. `sam-api-prod` Worker version `d80bc548-1a6e-44de-b7bd-13fc5a1d7cb3` verified from deployment output. Earlier skipped runs do not count as shipping.
- Production basic smoke at 17:13 UTC: API health HTTP 200 healthy; app HTTP 200 HTML. Read-only `ops_search_errors` for API errors containing `/sleep` since 17:08:45 UTC returned zero, with no remaining pages. This short observation window is not a full production lifecycle test; no production fixtures were created.
- Idea `01M7N5WSNYB6EYQGK8BWMRH1K7` marked completed after shipping; active coordinator received the final release report. Three original incident backlog records archived in #3036.

## Completion validation

| Check                      | Verdict | Evidence                                                                                                                            |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A: Research → checklist    | PASS    | Every designed failure is covered by implementation and checklist.                                                                  |
| B: Checklist → diff        | PASS    | Producer errors, manual route mappings, transport causes, contract docs and incident archives present.                              |
| C: Criteria → verification | PASS    | Real-SQL route and mutation tests, retained live feature checks, final staging and production proof above.                          |
| D: UI → backend            | PASS    | Existing API message propagation and chat error rendering; six exact messages exercised. No new UI inputs.                          |
| E: Multi-resource          | PASS    | VM/Instant controls, timeout recovery success/failure and unrelated-fault controls.                                                 |
| F: Vertical slice          | PASS    | Combined app, real SQL, actual sleep producers and transport boundary; exact responses, compute release and unrelated 500 controls. |
