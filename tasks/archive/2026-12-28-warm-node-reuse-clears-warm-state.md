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

- [x] Placement writers clear `warm_since` atomically (reserve, attach, restart)
- [x] `markActive` guarded (warm + occupied only, serialized) and called after a cleared mark
- [x] Named refusal reasons in `tryClaimSerialized` + `claim_refused` decision
- [x] TaskRunner claim loop logs refusals and records thrown errors
- [x] Fix the stale comment in `warm-node-claim.ts`
- [x] Tests: running-path reuse → workspace leaves → warm window restarts, node survives old
      deadline; claim-path control; the NodeLifecycle refusal reasons `no_lifecycle_state`,
      `node_active`, `claimed_by_other_task`, `node_destroying`, `task_missing`, `task_terminal`,
      `node_not_running` and `incumbent_claim` (`source_task_revoked` is asserted as the returned
      reason in `node-lifecycle-do.test.ts`; `recovery_guard_unmet` and `claim_write_refused` have
      no case of their own); the TaskRunner reasons
      `claim_threw`, `no_lifecycle_state`, `agent_version_incompatible` and
      `past_lifetime_cutoff`; the restart and attach-precreated writers; each new guard proven by
      deletion. The other TaskRunner reasons (`not_authoritative`, `insufficient_resources`,
      `selection_unresolved`, `startup_backlog`, `node_no_longer_warm`, `no_capacity_after_claim`,
      `persisted_claim_node_gone`, `claim_refused_unnamed`) go through the same recorder and have no
      case of their own
- [x] Review H1: `releaseClaim` warmed a node another path had placed a workspace on; it now
      decides like `markIdle` and is serialized
- [x] Review M1: `markIdle` writes the D1 warm mark only while the node is empty, so a placement
      landing after its occupancy read keeps the node active
- [x] Review M2: the lifetime-cutoff filter and an unusable persisted claim record their reason
- [x] TaskRunner refusal rows deduplicated per node and reason; drop writes issued together
- [x] Unbounded incumbent claim filed: `tasks/backlog/2026-12-28-warm-claim-incumbent-unbounded.md`
- [x] TaskRunner pre-loop filters (authority, agent version, resources, selection, startup
      backlog) record the warm nodes they drop, so a node that never reaches `tryClaim` is visible
- [x] Round-trip budget test and placement tests still green
- [x] Staging: reproduce A with reasons recorded (not reproduced, see notes); verify B end to end; clean up
- [ ] Notes on both ideas; result to parent task

- [x] Docs: `architecture/durable-objects.md` describes placement ending a warm window and the
      named refusal reasons

## Implementation notes

- Tests: `tests/workers/warm-node-reuse-window.test.ts` (running-node incident, claim-path control,
  TaskRunner `claim_threw`, `no_lifecycle_state`, pre-loop drops, failed `markActive` degraded
  path with and without the alarm firing),
  `tests/workers/warm-node-claim-release-and-race.test.ts` (`releaseClaim` on an occupied node and
  an empty-node control, the `markIdle` placement race and its control, restart and
  attach-precreated writers),
  `tests/workers/node-lifecycle-claim-refusals.test.ts` (one case for eight of the eleven DO
  refusal reasons plus a control), `workspace-resource-capacity-races.test.ts` (a refused placement keeps the warm mark).
- A test fixture showed a claim written a year earlier still blocks the node: the persist
  predicate's incumbent check has no time bound. Production 2026-12-28 has no stale holders (2
  live `in_progress` claims, none older than a day, none on warm nodes), so it is not the live
  cause of A; filed as `tasks/backlog/2026-12-28-warm-claim-incumbent-unbounded.md`.
- A failed `markActive` after the D1 clear is safe: the alarm's D1 fence keeps the occupied node
  (`warm_handoff_preserved`), and the handoff no longer reads it as `already_warm`, so the window
  restarts (tested).

- Staging2, deployed `cd47909a2` (2026-12-28): T1 provisioned node `01MAX52BXB9K3DEMYMMEF56WPM`,
  its workspace left → `handed_to_warm` (warm until 02:20:50Z). T2 claimed it normally
  (`claimed` / `warm_node_reused`): **A did not reproduce.** A workspace then created directly on
  the warm node (`POST /api/workspaces` with `nodeId`, the `reserveWorkspacePlacement` path)
  recorded `marked_active` / `workspace_placed` and cleared `warm_since`; deleting it recorded
  `handed_to_warm` with a new deadline 02:28:28Z (the old code would have skipped `already_warm`
  and kept 02:25:42Z). Node, tasks and chats deleted afterwards.
- The original staging2 A tasks' `placement_explanation_json` holds only the running-node ranking;
  the warm path left nothing, which fits a silent pre-loop drop (the TaskRunner filters before
  `tryClaim` recorded nothing). Those drops are now recorded with a reason; A stays open until a
  recurrence names one.

## Acceptance criteria

- [x] Any placement on a warm node clears D1 `warm_since` and the DO warm status
- [x] After the reusing workspace leaves, the warm window restarts from that moment
- [x] Every claim refusal records a named, aggregatable reason
- [x] A is reproduced and fixed, or the PR and idea say plainly that it is still open
