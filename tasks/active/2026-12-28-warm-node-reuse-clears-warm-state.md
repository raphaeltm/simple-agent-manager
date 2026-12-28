# Warm node reuse: clear the warm mark on every placement, and name every claim refusal

SAM idea `01MAX1E5T09P5CFHG319QCCFYP`; investigation note on idea `01MANWR095B9N30AHTHCMB40RW`
(2026-12-28, section 4). SAM task `01MAX1QV2J8CBDY0SW7XSNAN43`.

## Problem

**B (confirmed).** A warm node reused through the running-node path (`findNodeWithCapacity` →
`reserveWorkspacePlacement`), a direct workspace create, or a workspace restart keeps its warm
mark: `nodes.warm_since` and the NodeLifecycle DO `warm` status both stay set, and
`markActive` has no callers. When that workspace leaves, `handOffEmptyWorkspaceNode` skips with
`already_warm` (`node-warm-handoff.ts`, `skipReason`), so the warm window is not restarted, and
the DO alarm destroys the node at the original `warmSince + timeout`.

**A (cause unknown).** On staging2 two starts found a warm node and `NodeLifecycle.tryClaim`
returned not claimed with no decision row and no log. Every refusal branch is silent.

## Research findings

- Only NodeLifecycle writes `nodes.warm_since` (`node-lifecycle-warm-pool.ts:updateD1WarmSince`,
  `node-lifecycle.ts:handoffIdleNode`) besides the cleanup sweep clearing it
  (`node-cleanup/node-phases.ts`).
- Three writers place a workspace on a node, all bypassing the claim:
  `reserveWorkspacePlacement` (TaskRunner `workspace-steps.ts`, route `workspace-create.ts`),
  `attachPrecreatedWorkspacePlacement` (`direct-workspace-creation.ts`), `reserveWorkspaceRestart`
  (`routes/workspaces/lifecycle.ts`).
- `warm-node-claim.ts` already assumes "`warm_since` is cleared by NodeLifecycle after a
  placement lands" — that was never implemented.
- The DO alarm's `handoffIdleNode` occupancy fence saves an occupied node; it does not help a node
  whose reusing workspace has already left.
- Production, 14 d (`sam-prod`, 2026-12-28): 173 warm windows. 18 had a workspace placed through a
  non-claim path (12 ended by `warm_handoff_preserved`, 2 by `warm_expired_destroying`, 4 by a
  later `claimed`). **2 of the 77 warm expiries destroyed a node that had been reused during its
  window** (nodes `01M9TFN79GZF9MEXBY8TP85MMD`, `01M9XY2M8DCWNV7D7PN89SSS57`; both expired ~10 and
  ~20 min after their session went idle instead of 30). Most of the 160 `already_warm` skips are a
  duplicate handoff <1 s after `handed_to_warm`, not reuse.
- staging2 A evidence: the node was deleted at 00:37:45Z and `tasks.claimed_warm_node_id` is
  `ON DELETE SET NULL`, so the investigation's "no incumbent claim" read (00:39Z) could not see one.
  `claimed_warm_node_at` (not an FK) is NULL on every staging2 task since 20:00Z, so no task held a
  claim. Remaining candidate branches: DO state missing/not warm, or the persist UPDATE refusing.

## Design

- Condition: "a workspace now occupies this node". Signal used by handoff: `nodes.warm_since`. They
  diverged because placement never cleared the signal. Fix the signal at the writer: each placement
  write runs in one D1 batch with `UPDATE nodes SET warm_since = NULL ... WHERE warm_since IS NOT
  NULL AND EXISTS (the placed workspace)`, so the clear is atomic with the placement and costs no
  extra round trip.
- When that clear changed a row, retire the DO warm timer with `markActive` (best effort; one DO
  RPC only on a warm node). `markActive` becomes serialized and only moves `warm → active` while
  the node is occupied; it never touches an `active` claim or `destroying`.
- Every `tryClaim` refusal returns and records a named reason (`claim_refused` decision); the
  persist refusal is broken down with one diagnostic read on the refusal path only. The TaskRunner
  logs every refusal and records thrown claim errors.

## Checklist

- [ ] Placement writers clear `warm_since` atomically (reserve, attach, restart)
- [ ] `markActive` guarded (warm + occupied only, serialized) and called after a cleared mark
- [ ] Named refusal reasons in `tryClaimSerialized` + `claim_refused` decision
- [ ] TaskRunner claim loop logs refusals and records thrown errors
- [ ] Fix the stale comment in `warm-node-claim.ts`
- [ ] Tests: running-path reuse → workspace leaves → warm window restarts, node survives old
      deadline; claim-path control; each refusal reason; each guard proven by deletion
- [ ] Round-trip budget test and placement tests still green
- [ ] Staging: reproduce A with reasons recorded; verify B end to end; clean up
- [ ] Notes on both ideas; result to parent task

## Acceptance criteria

- [ ] Any placement on a warm node clears D1 `warm_since` and the DO warm status
- [ ] After the reusing workspace leaves, the warm window restarts from that moment
- [ ] Every claim refusal records a named, aggregatable reason
- [ ] A is reproduced and fixed, or the PR and idea say plainly that it is still open
