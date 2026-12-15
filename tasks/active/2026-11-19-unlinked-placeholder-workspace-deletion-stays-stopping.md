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

- [ ] Determine from the NodeLifecycle DO state why `confirmUnassignedWorkspaceDeletion` refused
      for a placeholder whose provisioning attempt was failing and whose node was later deleted.
- [ ] A never-attached workspace whose provisioning work is terminal, cancelled or whose node is
      gone reaches `deleted` without operator action, with a test through the real deletion entry point.
- [ ] Every fence that keeps such a row in `stopping` has a time bound and an escalation path.
- [ ] Existing stuck staging rows are resolved by the fixed path, not by hand-editing D1.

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

- [ ] Record precise refusal and sanitized persisted intent state through the existing deletion RPC.
- [ ] Inspect staging refusal before changing acceptance gates.
- [ ] Seal cancelled provisioning only with current exact workspace authority and no live attempt.
- [ ] Reconcile terminal intents without mistaking allocation completion for workspace attachment.
- [ ] Add bounded durable unassigned deletion retry and specific quarantine/escalation.
- [ ] Real HTTP/Workers/SQL regression: failing attach, host deletion, automatic finalization.
- [ ] Live in-flight provisioning, identity mismatch, missing proof and provider controls.
- [ ] Prove new guard tests red before the fix; run appropriate quality checks.
- [ ] Local specialist reviews, staging live flow, old-row retries, VM cleanup.
- [ ] Archive task, merge after gates, production health/version, report to coordinator.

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
