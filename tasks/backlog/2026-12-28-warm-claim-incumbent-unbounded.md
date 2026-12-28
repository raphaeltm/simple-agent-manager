# Warm-node claim: the incumbent check has no age bound

## Problem

`persistWarmNodeClaim()` (`apps/api/src/durable-objects/node-lifecycle-warm-claims.ts`) refuses a
warm-node claim while any other non-terminal task has `tasks.claimed_warm_node_id` set to the node.
That predicate has no time bound. A task that claimed a node and then stalled in a non-terminal
status without releasing its claim (for example `queued` forever after a lost TaskRunner) blocks
every later claim of that node until the warm window expires and the node is destroyed.

Every other "is this node held?" check uses a bounded placement-claim window
(`hasRecentPlacementClaim`). The incumbent check does not, so a stale claim is treated as live.

## Context

Found while fixing warm-node reuse (PR #3327,
`tasks/archive/2026-12-28-warm-node-reuse-clears-warm-state.md`). Since that PR every refusal is
recorded as a `claim_refused` decision with reason `incumbent_claim` and the incumbent's task id
in `detail_json`, so a stale holder can now be counted. A production read on 2026-12-28 found no
stale holders, so this is latent, not an observed incident.

Two tests depend on the current behaviour and must change with it:
`blockWarmClaim()` in `apps/api/tests/workers/warm-node-reuse-window.test.ts` (uses a two-day-old
claim to force the running-node path) and the `incumbent_claim` case in
`apps/api/tests/workers/node-lifecycle-claim-refusals.test.ts`.

## Acceptance Criteria

- [ ] Query production `node_lifecycle_decisions` for `incumbent_claim` refusals and the age of the
      incumbent's `claimed_warm_node_at`, to see whether stale holders occur
- [ ] Decide the bound: reuse the placement-claim window, or clear a claim when its task leaves the
      start path; the claim and the explainer (`explainWarmNodeClaimRefusal`) must use the same predicate
- [ ] Test: a stale incumbent no longer blocks a claim; a live incumbent still does (control)
- [ ] Update `blockWarmClaim()` to refuse the claim another way
