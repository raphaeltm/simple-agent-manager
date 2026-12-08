# Inbox replies must reach a running turn

## Problem and preflight

Second human reply was invisible to a running agent for 85 minutes while withAgent was true. No private message text or raw logs belong in GitHub.
Classes: cross-component-change, business-logic-change, public-surface-change, docs-sync-change, ui-change.
Trace: browser reply route → operations D1 reservation → authorized sendChat → ProjectData acceptance/alarm → VM adapter → current session target → receipt. Inbox replies defaulted to queue; busy prompt retries wait for turn end. withAgent meant only an unacknowledged ledger row exists.
Reuse existing steering and queued fallback. Preserve permission rejection before delivery, and queue attachment/oversize payloads. Keep inbox list/count D1-only; mirror terminal outcomes with a configurable pending deadline. Pending reply IDs survive every delivery outcome.
Use provided isolated checkout and assigned branch; main is protected. Preserve preexisting config modification.

## Evidence and limits

Production Worker evidence proves acceptance RPC at 22:53:22.707Z, after replacement wake at 22:48:45.797Z and prompt start at 22:48:50.070Z. Ops story/timeline/error search did not expose the canonical mailbox attempt/receipt. Coordinator has no further receipt evidence. Therefore production acceptance is confirmed; queued versus dropped versus old-target delivery is not conclusively known. Do not claim a historical VM attempt or workspace mismatch as fact.
The real-entry regression reproduces the observed shape on the original code: first reply reaches idle chat once; after it is handled, second reply while busy never arrives. Switching inbox text to the existing steer lane makes both reach the runtime, including replacement workspace resolution. The proven code defect is queue-only delivery for inbox follow-ups, plus a visibility predicate that equated acceptance with delivery.

## Implementation and writer inventory

- sendChat selects existing steering only for inbox text fitting the final enriched/header mailbox limit; attachment/oversize payloads retain the prompt lane. Both adapter lanes enforce inbox permission preflight.
- Canonical mailbox remains authoritative. Additive D1 delivery_state projection has pending/delivered/failed states; no legacy delivery confirmation is invented. Shared list/count/detail/agent visibility predicate returns failed or overdue pending items. Runtime inbox.replyDeliveryWaitMinutes defaults to 2, configurable 0–30. Count supplies the next deadline, and the mounted badge invalidates inbox queries once at that deadline.
- Terminal writers projected after canonical commit: delivery runner success/failure/ambiguity; alarm TTL/max-attempt retirement; task cancellation (including uncertain retry quarantine); explicit mailbox cancellation; sender revocation/departure; expired-grant sweep; expired-grant replacement during grant creation. Projection failures leave pending rows visible after the bound. D1 updates are scoped by project/ref/message and only transition pending once.
- withAgent is separate from pendingReplyIds/acknowledgement; refusal lists pending IDs with bounded disclosure and recovery instructions. Failure copy says delivery is not confirmed, since ambiguous transport does not prove non-delivery.

## Checklist

- [x] Production evidence inspected; exact historical receipt unavailable, gap recorded
- [x] Real-entry regression red before fix, green after
- [x] Mid-turn steering after workspace replacement
- [x] Idle reply exactly once; permission and attachment/oversize controls
- [x] Bounded pending/failed visibility across detail/list/count/agent
- [x] Respond refusal names pending IDs
- [x] Documentation and specialist reviews (follow-up writer tests pending final run)
- [ ] Final lint/typecheck/test/build and full CI
- [ ] Live staging two-reply exchange and cleanup
- [ ] Ready PR, CI, CodeRabbit; honor runner Health Check hold
- [x] Idea PR note (idea stays open)
- [ ] Coordinator handoff; complete idea only after production

## Validation and release

Initial red/green real-entry tests: 2 fail on original queue lane; 2 pass after fix. Extended Workers capability/regression suite: 19 passed before expired-grant renewal case addition. Permission/acceptance controls: 17 passed. Web model/deadline tests passed. Full typecheck 38/38 and build 19/19 succeeded; lint 23/23 succeeded with existing warnings. Full test rerun in progress (first attempt collided with concurrent www build; next exposed newly added grant-replacement red test during implementation).
UI specialist PASS: mobile/desktop in dark/light, 4 screenshot cases passed, rubric 4/4/4/4/5. Screenshot evidence PR3064 comment 7511137216.
PR https://github.com/raphaeltm/simple-agent-manager/pull/3064. Primary staging queued for 09:31 UTC; wake scheduled. If staging's sole failure is runner Health Check, verify live then hold ready PR without merging. Production validation is normal-operation smoke only; explicitly record if no natural two-reply exchange occurs.
