# A Node Whose Allocation Never Resolved Is Never Retired

## Problem

Staging node `01M6J4ZSE7XJEZGMXXEWJ8CYDJ` (created 2026-11-04 02:07 UTC) never received a provider
instance. Direct provisioning ended with:

> Allocation unresolved; operator recovery required: Allocation inventory has no exact match; a
> second create is forbidden

The node moved to `destroying`. Every cleanup sweep since then fails with:

> Failed to destroy stale destroying handoff node: Cannot reconcile providerless VM
> 01M6J4ZSE7XJEZGMXXEWJ8CYDJ: allocation remains unresolved despite empty inventory

Cleanup backs off for an hour each time. Nothing retires the node.

- Its workspace `01M6J4ZSW767BF322X7Y0NDAJG` stays in `stopping`: "Runtime deletion unconfirmed after
  attempt 1 (node assignment unavailable)".
- `DELETE /api/nodes/:id` returns 409: "Node runtime termination is not confirmed".

Refusing a second create is correct; the gap is what happens afterwards. The provider inventory
is empty, which alone cannot prove no VM exists to bill. Even so, the safety fence holds the rows forever, with no
time bound and no escalation beyond an hourly error row. This is the class Raphaël asked to
eliminate in 2026-10 (InfrastructureLifecycle knowledge): every fence that blocks automatic
cleanup needs a time bound and an escalation path.

## Context

Found during staging verification of lifecycle latency monitoring
(`tasks/archive/2026-11-04-lifecycle-latency-monitoring.md`). The new watchdog alerted the
workspace's `stopping` state at 03:16 UTC as designed.

Around the same time Hetzner returned `403 shared core limit exceeded` for a new staging VM. The
account, shared with production, was at its vCPU quota, which may explain the unconfirmed
create.

## Acceptance Criteria

- [ ] An unresolved allocation whose inventory stays empty across a bounded number of checks
      (configurable), past a configurable age, is retired as `runtime_terminated` with a recorded
      proof reason, and its workspaces finish deletion.
- [ ] An inventory that shows a matching server keeps the current fence (no regression).
- [ ] An alert fires when the bound is reached, naming the node and the provider.
- [ ] Test through the real cleanup sweep with a fake provider inventory: empty, then matching.

## Reconciliation (2026-11-23, weekly queue reconciliation)

Still open, partly shipped. Operator removal for stranded nodes shipped; the automatic time-bounded retire as runtime_terminated plus alert is not implemented. Evidence: #2900 (6e1c998e5) operator-attested removal path; apps/api/src/services/strict-node-providerless-reconcile.ts:186-189 still throws teardown_allocation_unresolved with no bounded automatic retirement.

## GCP exact-name slice (2026-12-01)

Implemented in `tasks/archive/2026-12-01-gcp-providerless-exact-name-recovery.md`:
GCP exact name/zone lookup can recover a live VM or retire an authoritatively absent
allocation, after the create recovery window. Stored lifecycle decisions report
presence and absence. Never retire an allocation from repeated empty filtered lists
alone: the Nov 25 incident proves a billable VM can be missed that way.

Residual scope remains open for non-GCP absence proofs and the original configurable
generic escalation policy. This file must not be archived as wholly resolved by the GCP slice.

## Related unassigned rows without strict proof (2026-12-15)

During PR #3138, live workspace-create DO diagnostics and primary staging D1 distinguished
the original four proof exceptions. The Nov19 row has strict host-deletion proof but was later rebound by the staging harness; it is now an identity exception:

| Workspace                    | Original node                | Missing strict proof                                                                                         |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `01M6J4ZSW767BF322X7Y0NDAJG` | `01M6J4ZSE7XJEZGMXXEWJ8CYDJ` | Only `owner_attested_manual_deletion` audit, Nov7                                                            |
| `01M73GH6JMCM9TZGNKMT4J2K4J` | `01M73GH65N0542PA0ZV13AW6GN` | Only `owner_attested_manual_deletion` audit, Nov10                                                           |
| `01M73GRE2TCGNZZWAGK9BM4EGG` | `01M73GRDNT3TF4S3Y8T6110ENW` | Only `owner_attested_manual_deletion` audit, Nov10                                                           |
| `01M7RMD7HA25QMYFMACB8Q2788` | `01M7RMD7ADHMD443V4QAEQ7S1N` | Saved scope differs from harness-recreated project; live refusal `provisioning_identity_mismatch:project_id` |
| `01M2CX7BFQ64E1KY2E91148Y5C` | `01M2CX7B90KKPSJFPWJGX0JP6M` | No owner-deletion audit remains                                                                              |

The Nov10 intents are sealed complete; Sep13 and Nov4 are unresolved. None has live
provisioning or a scheduled provisioning retry. Absence of the node row or an empty provider
inventory does not supply the missing proof. PR #2497 deliberately rejects manual attestations
as strict owner-deletion audits. Preserve that rejection: do not launder attestation into a
strict runtime marker or erase these rows. PR #3138 adds bounded explicit-deletion retry with
stored named refusal/quarantine and escalation; proof acquisition or a separately designed
attestation-aware recovery remains tracked here. This note does not authorize that feature.

The coordinator amended acceptance5 again at2026-12-15 10:39UTC (event
`e351b0db-dc98-4237-85a6-109cee23e564`): preserve all five as named exceptions. The Nov19
workspace was created00:48:18.239, its node strictly deleted00:57:35.610, and its current
`voyajapp` project01M7RNCZHNYNHS7W6QQPSQRDF1 created01:05:39.893. This is staging harness
scope reconstruction, not evidence of a normal production lifecycle writer. Do not widen saved
project/chat ownership predicates to retire that fixture. PR3138 must prove a fresh real flow
instead; all five supported DELETEs now persist bounded retry/refusal/escalation state.
These notes track exceptions, not authorization for scope-drift or attestation recovery.
