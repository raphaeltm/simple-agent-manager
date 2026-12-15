# An Unlinked Placeholder Workspace Cannot Be Deleted After Its Attach Kept Failing

## Problem

On primary staging, workspace `01M7RMD7HA25QMYFMACB8Q2788` was created through
`POST /api/workspaces` without a `nodeId`. Its node `01M7RMD7ADHMD443V4QAEQ7S1N` booted, but the
placeholder attach (`attachPrecreatedWorkspacePlacement`) failed on every NodeLifecycle alarm, so
the workspace never received a `node_id`. That attach failure was the D1 expression-depth error
fixed in PR #2853.

After the test harness deleted the workspace and then the node:

- `DELETE /api/workspaces/:id` returns 202 `{ deletionStatus: "pending", reason: "runtime_deletion_unconfirmed" }`.
- The row stays `stopping` with `error_message` "Runtime deletion unconfirmed after attempt 1 (node
  assignment unavailable)" (`workspace-deletion.ts:requestWorkspaceDeletion`).
- The node row is gone and no provider instance was ever recorded on the workspace, so nothing
  bills, but nothing retires the row either.

Unassigned deletion asks the `workspace-create:<workspaceId>` NodeLifecycle DO
(`confirmUnassignedWorkspaceDeletion`), which is the same key `scheduleDirectProvisioning` uses.
Why it refused here is unverified. A likely candidate is that the DO's provisioning attempt was
still retrying the failed attach when deletion was requested.

Four older staging rows show the same shape (`stopping`, `node_id` NULL): `01M2CX7BFQ64E1KY2E91148Y5C`,
`01M6J4ZSW767BF322X7Y0NDAJG` (tracked separately in
`2026-11-04-providerless-node-allocation-unresolved-never-retires.md`), `01M73GH6JMCM9TZGNKMT4J2K4J`,
`01M73GRE2TCGNZZWAGK9BM4EGG`.

## Context

Found 2026-11-19 during PR #2853 staging verification (task `01M7PX4F5CPXBW4TEZCHCRAGC6`).

## Acceptance Criteria

- [x] Determine from the NodeLifecycle DO state why `confirmUnassignedWorkspaceDeletion` refused
      for a placeholder whose provisioning attempt was failing and whose node was later deleted.
- [x] A never-attached workspace whose provisioning work is terminal, cancelled or whose node is
      gone reaches `deleted` without operator action, with a test through the real deletion entry point.
- [x] Every fence that keeps such a row in `stopping` has a time bound and an escalation path.
- [x] Fresh live placeholder flow retires through supported deletion; all five historical fixtures retain specific bounded refusal/escalation. Coordinator amendment10:39UTC classifies Nov19 scope reconstruction as a staging artifact; preserve ownership predicates and record it with the other four exceptions. No D1 edits.

## Implementation plan (2026-12-15)

Change classes: business-logic-change, cross-component-change, security-sensitive-change.
Trace: workspace DELETE → cleanupWorkspaceForDeletion → attemptWorkspaceDeletion →
workspace-create NodeLifecycle confirmation → exact intent/account/audit proof → shared finalizer.
The provisioning continuation's attach and dispatch writers enforce current workspace authority.
The provider VM/node is the billable entity; deleting the placeholder must never imply its host
was terminated without strict proof.

Verified primary staging D1: all five incident rows remain stopping with NULL node_id.
Current confirmation exposes no persisted intent diagnostics. First instrument the existing
confirmation RPC so staging can name its exact refusal before relaxing any predicate.
Pending deletion scheduling currently exits for NULL nodeId, so there is no automatic retry.
No external API contract change is planned; diagnostics and configurable retry bounds will be
documented with the existing lifecycle configuration.

- [x] Record precise refusal and sanitized persisted intent state through the existing deletion RPC.
- [x] Inspect staging refusal before changing acceptance gates.
- [x] Seal cancelled provisioning only with current exact workspace authority and no live attempt.
- [x] Reconcile terminal intents without mistaking allocation completion for workspace attachment.
- [x] Add bounded durable unassigned deletion retry and specific quarantine/escalation.
- [x] Real HTTP/Workers/SQL regression: failing attach, host deletion, automatic finalization.
- [x] Live in-flight provisioning, identity mismatch, missing proof and provider controls.
- [x] Prove new guard tests red before the fix; run appropriate quality checks.
- [x] Local specialist reviews, staging live flow, old-row retries, VM cleanup.
- [x] Archive implementation after mandatory task-completion validation.
- [ ] Release workflow (intentionally post-archive): merge after all final checks, then monitor production and report health/version to the coordinator. Track this release gate in PR3138 and the active SAM task; do not mark the SAM task complete before it finishes.

Separate scopes: generic providerless allocation and legacy Instant stopping without explicit
intent remain open. Neither missing rows nor repeated empty inventory alone is termination proof.

## Local reproduction before fence changes

Added real Workers/SQL HTTP regression with a BEFORE UPDATE trigger that makes the actual
placeholder attach fail. It confirms the durable intent remains pending with allocationComplete,
no runtime dispatch occurred, workspace DELETE returns 202, and the real node DELETE returns 200.
Re-requesting workspace deletion still returns 202: the intended final 200 assertion is RED.
The paired test suspends the actual provider POST and proves DELETE remains 202 while that
request is in flight (PASS). Two selected tests collected, one expected regression failure,
one control pass; forty existing tests skipped in this focused run.

The original forty-test suite passed before the new regression and after diagnostic changes.
Root typecheck: 38/38 tasks successful. Root lint found only two new import/export sorting
violations, corrected with eslint autofix; narrow revalidation follows. No acceptance gate has
yet been relaxed. Initial trigger fixture used D1 exec's newline-framed API incorrectly; fixed
to execute the complete CREATE TRIGGER with prepare().run() before judging discrimination.

Historical evidence: the Nov19 node retains a strict owner-deletion audit. The separately tracked
Nov4 providerless node retains only owner_attested_manual_deletion. Prior PR2497 deliberately
excludes manual attestations from strict absence proof and has an explicit rejection regression;
this distinction must not be silently removed to satisfy a row-count target.

## Live DO diagnosis (2026-12-15 09:52 UTC)

Diagnostic-only head58d26c7dc deployed via primary installation service job
`eb6a3e3e9ce448862a30b2bcfea8bdfa`, completed09:52:16UTC. Workload-identity login as the
existing staging test owner succeeded. Re-requested all five DELETEs (202); diagnostics are
returned by the actual provisioning-owner DO and persisted through the normal deletion path.

- Nov19 `01M7RMD7HA25QMYFMACB8Q2788`: intent **failed**, **allocationComplete=true**,
  inFlight=false, nextAttemptAt=null. The allocationComplete early return is the exact blocker,
  not a live provisioning retry. Its original node has strict owner-deletion audit.
- Nov10 `01M73GH6JMCM9TZGNKMT4J2K4J` and `01M73GRE2TCGNZZWAGK9BM4EGG`: intent **complete**,
  allocationComplete=false, inFlight=false, nextAttemptAt=null. The failed/unresolved-only
  allowlist incorrectly refuses these already sealed intents.
- Sep13 `01M2CX7BFQ64E1KY2E91148Y5C` and Nov4 `01M6J4ZSW767BF322X7Y0NDAJG`: **unresolved**,
  allocationComplete=false, inFlight=false, nextAttemptAt=null. They pass these initial gates;
  their independent proof refusal still needs classification. Nov4 audit is manual-attested,
  deliberately not accepted as strict proof.

Independent preliminary Cloudflare/security review confirms allocationComplete is a provider
publication marker, not workspace attachment evidence. Keep pending/reporting unchanged while
host exists; only seal them after independent strict host absence proof succeeds. Provider POST
CAS rejects a removed node; already admitted uncertain creates cannot produce a strict audit
from empty Hetzner inventory. Keep request/alarm until finalization succeeds; callbacks must run
outside the provisioning mutex. Existing snapshot cleanup and lifecycle finalizer must be reused.

## Acceptance refinement from dispatch coordinator (2026-12-15)

Coordinator event `02a8b3cc-fe19-4845-b686-1747acc694cc` explicitly amends acceptance5:
resolve the Nov19 placeholder by re-requesting supported deletion; keep the other four visible,
with bounded specific refusal/quarantine and escalation. Do not bypass manual audit rejection,
change billing/ownership semantics, or introduce attestation recovery. Their exact node/audit
mapping and residual scope are recorded in the existing providerless-node backlog file.

## Candidate implementation and validation (2026-12-15)

Head `6dbcf1ff6552785838bc8c48a80d6b3bff0445dd` accepts independent strict termination
proof despite the allocation/complete marker, seals pending/reporting replay under the provisioning
mutex only after that proof, and owns one durable deletion retry per workspace-create object.
Central alarm scheduling preserves both provisioning and deletion deadlines. Retries reuse
canonical snapshot cleanup and lifecycle finalization, including persisted deleted/proof rows
whose mirror write failed. The final full row is checked against the originally captured identity.

Existing configurable DEFAULT_WORKSPACE_DELETION_RETRY_BASE_MS(60s), RETRY_MAX_MS(1h),
MAX_RESIDENCE_MS(24h) bound absence, post-proof finalization, and escalation receipt episodes.
Provider inventory uses the existing configurable5s background timeout. Expected volume is one
request/attempt per workspace-create owner, with no global scan; one due attempt per alarm.
Permanent refusal leaves hot retries and preserves stopping; finalizer quarantine preserves proof
and status. A strict idempotent admin-log receipt is the escalation completion condition;
notifications remain an additional best-effort channel. Failed checks/repeated DELETEs never
renew clocks.

Local specialist Cloudflare/security PASS, test-engineer/constitution/doc-sync PASS by inspection.
All reviewer findings fixed: pre-probe alarm, A→B identity race, bounded post-proof finalization,
and durable isolated escalation with strict persistence rather than swallowed observability errors.
Five related Workers suites pass125/125. Focused escalation SQL failures pass5/5, including actual
observability INSERT failure, retry recovery/exhaustion and operator notification.
Surgical removal of initialalarm/full-rowguard/finalizationclock/receiptfailure handling produces
five expected failures; actual suspended-provider control still passes. Candidate source restored.
Final63-test suite, root checks, staging and external gates follow.

Regression class: allocation completion is not attachment completion. The previous status/flag
proxy blocked strict host proof, and null-node deletion had no durable retry owner. Real HTTP,
DO storage and migrated SQL tests now reproduce both the attach failure and the deferred finalizer.

## Live validation and second acceptance amendment

Fixed6dbcf1ff6 deployment completed10:34:42UTC through installation job
8d2af898e94b435dd496e4623e81dccd. Supported DELETEs expose four missing strict audits and one
Nov19 provisioning identity mismatch. Nov19's current project was created after both workspace
creation and strict host teardown. Coordinator evente351b0db-dc98-4237-85a6-109cee23e564 says
preserve scope predicates and classify the harness-reconstructed row as an exception; a normal
production scope-drift path has not been demonstrated. No scope-drift acceptance was added.
Named per-field refusal diagnostics added in7c5fe63ed;4 real HTTP/Workers tests pass and
Cloudflare/security follow-up review passes. A final pure helper extraction addresses Sonar
complexity without changing predicates. Historical exceptions remain in the providerless tracker.

Fresh Playwright flow in fsn1 returned provider412(error during placement), with no paid VM
created. Its placeholder and test project were deleted through supported APIs(200 each).
One bounded hel1 retry is approved; no loop across provider offerings. Staging starts with zero
active nodes. Final candidate deployment/live proof and archive gates are still pending.

## Final live flow (2026-12-15 11:00UTC)

Deployment7c5fe63edc4cb5e47919f09e2014843cda5a474d completed10:54:05.425 via installation
job8d779f1fe93e57bcf8fda9821a6cd8e0. Cloudflare deploymentab00605b-7d49-4ae2-a93d-2594877de2d3
records the full commit annotation and100% traffic. Supported DELETEs confirm Nov19 refuses
`provisioning_identity_mismatch:project_id` with its exact original creation timestamp. The other
four refuse `strict_owner_deletion_audit_missing`; all now have bounded owned retry/escalation.

The first hel1 harness missed the placeholder window because the public NodeResponse does not
expose providerInstanceId. It created180909676, then strictly deleted the node(200), cascaded its
workspace(404 on cleanup), and deleted its project(200). Strict owner audit10:57:07.812, API
nodes200[], and installation D1 no active or matching provider rows confirmed cleanup before
retry. Coordinator event88dc0ff9-576b-4430-8fde-1539f559ea3a approved one corrected retry only;
no capacity or timing loop was used.

Corrected Playwright/API flow uses a read-only real D1 join to observe provider allocation and
null workspace assignment together. Job sx-edd62680150ec62fb5829f1416fc1d8ed34bd211d1a7c84ffaa2da8b2733622d
completed0 at11:00:18.700:

- Workspace01M9WNQJB7Z5Y5B7CBF9P0W5AK created without nodeId; D1 showed node_idNULL while
  its original node01M9WNQJ0YC3RM4BAV8A7G2QFB held paid Hetzner instance180910241.
- DELETEworkspace202 pending/stopping while the host still existed: the live control refused.
- DELETEnode200 through strict provider teardown, then DELETEworkspace200 deletionStatusconfirmed.
- D1 workspace query returned[], API node list returned[], cleanup node/workspace404 and project200.
- The real SQL attach-failure→node-deletion→automatic-alarm regression remains covered by the
  Workers suite. The live test exercises deletion before attachment and host teardown through
  real APIs; it does not recreate the already-fixed D1 expression-depth fault on staging.

Staging smoke12PASS/1optional performanceSKIP. Initial smoke output-directory EACCES recovered
with a writable scratch output path; no smoke test creates a VM. Candidate67Workers and the
last pure identity-helper extraction67Workers both pass, plus125 compatibility tests. Full root
quality65/65 and test41/41 tasks pass; API19210passed8skipped, web5656passed.
Cloudflare/security reviews including diagnostics/helper extraction pass; test/constitution/docs
reviews pass. Final task-completion review and release checks follow before merge.

## Completion validation / archive readiness

Local task-completion-validator reviewed main...HEAD plus working source/docs changes: A research,
B checklist, C criteria, E multi-resource selection and F vertical-slice PASS; D UI propagation N/A.
Its one minor stale tracker diagnostic was corrected to the observed project_id refusal before
archive. No unexplained unchecked implementation work remains. Release workflow is intentionally
tracked after this archive commit because the PR must contain the move before merge.

Final cleanup read at11:01:05 returned no active nodes and no rows for either paid test instance
180909676/180910241. Strict supported node deletion plus owner-deletion audits provide provider
termination proof; no manual D1 updates or provider credential readback was used.

Final Sonar maintainability follow-up also extracts the unchanged node/audit refusal explanation
into a helper. Security re-review confirms identical SQL, binding values, query order, return
strings and error propagation, with no acceptance or lock-boundary change. The same real HTTP/
Workers/SQL67-test suite validates this extraction before push.

## CI follow-up: graph-walk budget

Predecessor d09 CI run49525335832 API shard1/3 failed only the positive control in
analytics-selfhost-only.test.ts: its implicit5s timeout expired while walking the actual import
graph (6,385 other assertions passed). Its paired Worker graph walk already had30s, while the
shared helper explicitly defines GRAPH_WALK_TIMEOUT_MS60s for these large CI graph walks.
Both cases now reuse that existing budget; traversal and assertions are unchanged. Focused
2/2 tests pass after the change(3.80s), eslint passes, and the test-engineer/completion reviewer
approved this bounded CI unblock. Final full CI is still required; no failure is waived.
