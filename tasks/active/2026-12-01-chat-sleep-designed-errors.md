# Designed responses for chat Sleep edge cases

## Problem and research

The manual chat Sleep route converts only safe idleness deferrals to 409. Real claim contention, missing agent sessions, incomplete snapshots and hibernate timeouts escape to the global 500/error logger. Evidence is in the three November backlog records and idea 01M7N5WSNYB6EYQGK8BWMRH1K7.

Data flow: `useConversationActions.handleSleepConversation` → `api/session-access.sleepChatSession` → `chat-session-controls.registerChatSessionControlRoutes` → `session-sleep-execution.sleepWorkspaceSession` → snapshot claim/wait/verification → teardown. API client preserves `message`; hook renders `sleepError`.

Preflight: business-logic-change, public-surface-change, cross-component-change, docs-sync-change. No new external service, schema, auth or compute-release policy. Existing SAM checkout/output branch is already isolated; preserve its unrelated config modification. Use this task on the output branch rather than mutating main from the managed checkout.

Use typed domain errors with original internal messages, translated only by the manual chat route. Do not widen `isSafeSleepDeferral`: the scheduled retry accounting uses it. No retry budgets or compute teardown predicates change. Existing hibernate acknowledgement budget is configurable `NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS` (DEFAULT 5000ms), capture acceptance 300000ms and no-progress 120000ms; report timeouts rather than pretending a large capture completed. At the 256MiB default cap, 1MiB/s upload alone is 256s; an acknowledgement timeout is not proof of capture failure. Required retries remain bounded by the existing episode and fallback path.

## Checklist

- [ ] Typed producer errors for claim/no-agent/incomplete capture/hibernate timeout
- [ ] Manual-only 409/422 messages; no error-level logs for designed outcomes
- [ ] Combined app real-SQL route tests: conflict, no agent, slow capture, timeout, size refusal, 200, unrelated 500
- [ ] Delete each mapping separately and record red tests
- [ ] Verify chat UI displays exact messages
- [ ] Update API contract reference
- [ ] Local quality gates and specialist review
- [ ] Staging normal 200, conflict 409, no-agent 409; VM cleanup
- [ ] Archive three backlog files after completion validation
- [ ] PR idea note, green staging or coordinator-relayed waiver before merge
- [ ] Production version and ops_search_errors; then idea completion and coordinator report

## Merge constraint

Never merge on red staging health check without coordinator relay of Raphaël waiver from existing ask 01M8R81V4Q5376Y1TCTW1AQMZ6. Do not create another inbox item.
