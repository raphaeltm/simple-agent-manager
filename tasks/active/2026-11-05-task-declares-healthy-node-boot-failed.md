# Task fails "boot-failed node" for a node that became healthy

## Problem

On staging, task `01M6NHFEGH0QSDPXSJKYBY8532` (Claude Code VM, lightweight workspace, project
`hono`) failed at step `node_agent_ready` with:

> Cannot safely replace boot-failed node 01M6NHFR6BTNF6YGAJT8YEZDFK: ownership or empty-node proof missing

The node was created at 09:43:51Z and reported `agent_ready_at` 09:46:55Z (about 3 minutes, the
normal boot time for cx33 that morning). The task failed at 09:51:36Z. The node then stayed
`running`/`healthy` with no workspace, counted against the user's node capacity, and blocked the
next two tasks in `waiting_for_node_capacity` until it was deleted by hand.

So the TaskRunner judged the node boot-failed even though it became ready, then refused to
replace it, and nothing released it.

## Context

Found 2026-11-05 during live-steering staging verification (PR #2536). Three VM tasks were being
provisioned concurrently on the same user at the time.

## Acceptance Criteria

- [ ] Find why `node_agent_ready` declared the node boot-failed although `agent_ready_at` was set
      about 5 minutes before the failure (race between readiness callback and the step deadline,
      or reading the wrong record).
- [ ] A node the task gives up on is either reused, released to the warm pool, or deleted; it
      must not keep holding the user's node capacity with no workspace.
- [ ] Regression test through the real TaskRunner step with the readiness callback landing late.

## Current-main investigation (2026-12-15)

- Classified as business-logic and cross-component change. No external API changes.
- D1 staging query over every retained task found exactly the original incident and no more recent exact-error occurrences. Production ops found zero empty-node anomalies and zero exact-error matches since December 1.
- Current main `e4dd73ccf`: `handleNodeAgentReady` computes successful readiness from the callback-owned node row, but evaluates elapsed timeout before accepting success. Regression through the real step fails: expected workspace_creation, received node_provisioning. Historical callback timing alone cannot establish which branch ran in November; the current ordering defect is proven.
- Recovery persisted autoProvisioned=false before its quarantine guards. A refused quarantine threw permanently with no warm handoff, bypassing normal empty-node cleanup.
- Flow: node ready callback writes D1 -> TaskRunner alarm -> handleNodeAgentReady -> recoverNodeBoot -> quarantine CAS -> strict deletion OR readiness reuse / guarded warm handoff.
- Billable entity is the provider VM; no billing aggregation changes. No new timeout, dependency, infrastructure or migration.
- Existing readiness predicate, strict deletion, handOffEmptyWorkspaceNode and node lifecycle decision log are reused. Only failed-boot candidates pay additional reads; healthy polls gain no query.

## Implementation and verification plan

- [ ] Accept successful readiness before poll deadlines.
- [ ] Re-read callback state on persisted recovery and fence quarantine against callback changes.
- [ ] Persist specific refusal reason and hand abandoned nodes to guarded warm lifecycle.
- [ ] Exercise delayed callback and concurrent same-user TaskRunner alarms, plus genuine failure control.
- [ ] Prove regression discrimination; run quality checks and local reviews.
- [ ] Deploy staging, run bounded concurrent tasks, verify no stranded empty nodes and clean up VMs.
- [ ] Merge, monitor production deployment and health/version smoke only.
