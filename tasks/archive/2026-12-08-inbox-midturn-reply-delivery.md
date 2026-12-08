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
- Canonical mailbox remains authoritative. Additive D1 delivery_state projection has pending/delivered/failed states; no legacy delivery confirmation is invented. Shared list/count/detail/agent visibility predicate returns failed or overdue pending items. Runtime inbox.replyDeliveryWaitMinutes defaults to 2, configurable 0–30. Count supplies the server-relative delay to the next deadline, and the mounted badge invalidates inbox queries once at that deadline.
- Terminal writers projected after canonical commit: delivery runner success/failure/ambiguity; alarm TTL/max-attempt retirement; task cancellation (including uncertain retry quarantine); explicit mailbox cancellation; sender revocation/departure; expired-grant sweep; expired-grant replacement during grant creation. Projection failures leave pending rows visible after the bound. D1 updates are scoped by project/ref/message and only transition pending once.
- withAgent is separate from pendingReplyIds/acknowledgement; refusal lists pending IDs with bounded disclosure and recovery instructions. Failure copy says delivery is not confirmed, since ambiguous transport does not prove non-delivery.

## Checklist

- [x] Production evidence inspected; exact historical receipt unavailable, gap recorded
- [x] Real-entry regression red before fix, green after
- [x] Mid-turn steering after workspace replacement
- [x] Idle reply exactly once; permission and attachment/oversize controls
- [x] Bounded pending/failed visibility across detail/list/count/agent
- [x] Respond refusal names pending IDs
- [x] Documentation and specialist reviews; all follow-up writer tests passed
- [x] Final local lint/typecheck/test/build
- [x] Full CI on refreshed head and merged main passed
- [x] Live staging two-reply exchange and cleanup
- [x] Ready PR and staging green; CodeRabbit terminal skip (bot user); Health Check passed, normal release gates apply
- [x] Idea PR note; idea kept open until production shipment
- [x] Production deployment, smoke and bounded natural-exchange observation; idea completed after shipment
- [x] Coordinator handoff recorded with release evidence

## Validation and release

Initial red/green real-entry tests: 2 fail on original queue lane; 2 pass after fix. Extended Workers capability/regression suite: 20 passed including expired-grant renewal. Permission/acceptance controls: 17 passed. Web model/deadline tests passed. Full typecheck 38/38 and build 19/19 succeeded; lint 23/23 succeeded with existing warnings. Final full `pnpm test` passed 41/41 tasks: API 18,899 passed/8 skipped across 1,214 passing files/4 skipped; web 5,638 passed; ProjectData 576 passed.
UI specialist PASS: mobile/desktop in dark/light, 4 screenshot cases passed, rubric 4/4/4/4/5. Screenshot evidence PR3064 comment 7511137216.
PR https://github.com/raphaeltm/simple-agent-manager/pull/3064. Primary staging deployment 48024404963 passed including Health Check and smoke tests. Live Playwright passed 09:20–09:23 UTC on b3bcc08dd: both replies posted during the same running turn, both exact headers observed and IDs acknowledged. Dashboard, project overview/settings and chat loaded without page errors. Test item archived, session stopped, workspace confirmed absent. Production validation is normal-operation smoke only; explicitly record if no natural two-reply exchange occurs.

## Review follow-up

External Codex P2: browser clock skew could leave the original absolute-deadline timer unarmed after an early fetch. Count now supplies nextReplyCheckInMs; the timer re-arms on a successful response even if the duration repeats. Four rendered tests cover clock skew, repeated responses, deadline visibility, and bounded fallback, with discrimination. Security review PASS: permission preflight precedes steer, attribution remains server-derived, D1 projection cannot acknowledge or grant access.
Full local API run: 1212 files passed,2 fixtures failed (37 cases) because one recreated table lacked0271 and one fault injector matched the old query. Corrected fixtures/optional count assertions; focused100 tests and Workers20 pass. Final full suite passed as recorded above. Sonar style findings addressed by extracting attribution/preparation and flattening conditional strings. Sequential D1 batch await retained deliberately to bound in-flight I/O under mass expiry/cancellation; parallelizing would remove backpressure.
Primary staging lease acquired; initial run48022988257 cancelled while Cloudflare deployment job was still queued (no Worker upload) to include review corrections. Candidate b3bcc08dd deployed successfully; Cloudflare confirmed 100% Worker version dd642019-c195-411d-a1c6-f277e2ded597 and migration 0271. CodeRabbit requested08:48 via label/trusted workflow; skipped Bot user detected; trusted requests report startup_failure/no jobs. No retry loop or waiver.

Final pre-merge task-completion review: A–F PASS for implementation and staging, no gaps. Remaining release gates: final-head CI, merge, production deployment/smoke and natural-exchange observation. Main PR3063 merged with the canonical typed-JSON guard fix for the upstream3014 lint break; integrated without inbox runtime changes. Historical mailbox receipt remains unavailable; do not infer a delivery attempt or old-workspace binding.

Staging cleanup finished: both test chats stopped, both workspaces absent, inbox items archived. The empty test node was deleted through the owner API (200, subsequent GET404). Lease release48029229272 succeeded and staging is free.

## Production release and final validation

PR #3064 merged as `be22f5d87c4ecadde3ba66723880fb6782c588cd` at 10:31:28 UTC. Final PR CI 48032297783 and main CI 48040583596 passed. Production deployment [48043320703](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48043320703) succeeded. Cloudflare verification at 10:59:12 confirmed `sam-api-prod` serving that commit at 100%; API Worker version `e82461ae-ced8-4738-9742-fdd7930f5ee6`, migration 0271 applied. The runner did not confirm public health; workspace smoke at 11:04 UTC independently confirmed `/health` HTTP200 healthy and the app HTTP200. Authenticated project inbox reads also succeeded.

No natural production two-reply exchange was available during the bounded observation from 10:56 UTC through the 11:04 smoke. Available Worker log queries for inbox/reply routes returned no matches, and the current project inbox had no candidate exchange. Inbox-related error search returned zero. These sources are bounded and do not prove an installation-wide absence. No synthetic production resources or replies were created. The real two-reply acceptance test passed on staging; production observation is explicitly unverified rather than fabricated.

The idea was noted with the PR/deployment evidence and marked completed only after production shipment. Historical canonical mailbox receipt remains unavailable; the investigation proves acceptance and the reproduced code defect, not the exact historical transport outcome.

Final task-completion validation: A research/checklist PASS; B implementation/diff PASS; C acceptance/tests and documented production observation exception PASS; D UI/backend PASS (no new inputs); E current/replacement workspace selection PASS; F real-entry vertical slice and live staging PASS. All local reviewer findings addressed; final-head external Codex review completed with no findings, CodeRabbit terminal skip recorded. No deferred implementation or resource cleanup remains. This follow-up only records and archives the completed task.
