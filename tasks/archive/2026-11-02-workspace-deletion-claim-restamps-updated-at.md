# Workspace deletion retries re-stamp `updated_at` and delay the empty-node handoff

## Problem

`claimWorkspaceDeletionInD1` (`apps/api/src/durable-objects/node-lifecycle-workspace-deletion-support.ts`)
sets `updated_at = now` on every deletion attempt, including retries of a row that is already
`stopping`. `LAST_WORKSPACE_ACTIVITY_SQL` (`apps/api/src/scheduled/node-cleanup/shared.ts`), read by the
empty-node warm-handoff backstop (`scheduled/node-cleanup/empty-node-warm-handoff.ts`), treats that
column as workspace activity, so each retry pushes the backstop out again. This is the
liveness-as-idleness class from `.claude/rules/53-scheduled-handler-isolation-and-liveness-signals.md`
(a retry writer moving a clock another step schedules on).

## Context

Found while investigating node `01M69PPA2GA4WQBQMTDB97CXZ2` (production, 2026-11-02), in
`tasks/archive/2026-11-02-node-escape-unpinning-wait-reasons.md` (finding "Fix B"). Not the cause of
that node's 37-hour life (that was the completed-task drain, fixed in the same PR). Deletion retries
back off to one hour, so the delay is bounded at about an hour per retry, and bounded stranded-node
retirement (#2478) still retires the node. Deferred from that PR because `updated_at` on `stopping`
rows has other readers (stuck-stopping and deployment sweeps), so leaving it stale needs a reader
inventory first.

## Acceptance Criteria

- [x] Every reader of `workspaces.updated_at` for `stopping` rows is listed with what it decides
- [x] The handoff backstop no longer moves when a deletion attempt is retried (either the claim stops
      re-stamping, or the backstop reads a column only real workspace activity writes)
- [x] A worker test drives real failed deletion attempts and the real handoff sweep, and asserts the
      node is handed off on time; proven red against the current code
- [x] No other sweep changes behaviour (one test per affected reader)

## Implementation (2026-12-22)

The smallest safe fix is local to `sweepEmptyNodeWarmHandoff`: for `stopping` rows,
use `COALESCE(stop_runtime_confirmed_at, last_activity_at, created_at)`; otherwise retain
`updated_at`. This is the existing fallback used by `preservedVmRetirementActivitySql`,
without adopting that helper's snapshot semantics or changing its callers. No migration,
writer changes, shared predicate changes, environment changes or retention changes.

Clock writers: `workspace-stop.ts` records `stop_runtime_confirmed_at` after a VM
acknowledgement (and can refresh it on an explicit Stop cleanup retry); placement, rebuild and eviction clear it.
`lifecycle.ts` writes workspace `last_activity_at` on the real authenticated ready transition
through `transitionWorkspaceFromCallback`; `created_at` is creation. Deletion claims,
`claimDeletionTransition` and `persistDeletionDiagnostic` write none of these clocks.
The runtime acknowledgement takes precedence over readiness; legacy rows without either
age from creation. Other states still count cleanup/deletion as activity.

## Reader inventory for stopping workspace updated_at

Searched production TypeScript under `apps/` and `packages/`, including raw SQL, Drizzle
references, unqualified projections and response mappers, on base `c3f540b84`.

| Reader                                                                                                                  | Decision                                                                                       | Effect of fix                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `node-cleanup/empty-node-warm-handoff.ts`                                                                               | Empty healthy managed workspace VM past handoff grace → `markIdle`                             | Only changed reader; stable stopping activity clocks                                                         |
| `node-cleanup/node-phases.ts:sweepStaleWarmNodes`                                                                       | Stale warm node → destructive cleanup, or clear warm state if occupied                         | Unchanged `LAST_WORKSPACE_ACTIVITY_SQL`                                                                      |
| `node-cleanup/max-lifetime-candidates.ts` → `sweepMaxLifetimeNodes`                                                     | Last activity informs active/absolute-lifetime release and diagnostics                         | Unchanged shared expression                                                                                  |
| `node-cleanup/node-phases.ts:sweepIdleOrphanNodes`                                                                      | Old empty task-provisioned node → destructive cleanup                                          | Unchanged shared expression                                                                                  |
| `node-cleanup/cleanup-claim.ts:claimNodeForCleanup`                                                                     | Atomic workspace-idle fence before destruction                                                 | Unchanged; running nodes read updated_at; stopped/destroying or preserved authority uses preservation clocks |
| `node-cleanup/cleanup-refusal.ts` / `preserved-vm-retirement.ts:preservedVmRetirementActivitySql`                       | Diagnose/refuse retirement; updated_at fallback only outside stopped/sleeping/stopping/evicted | Unchanged; stopping already uses preservation/stop/activity/creation clocks                                  |
| `node-cleanup/workspace-phases.ts:sweepStaleStoppedWorkspaces`                                                          | TTL + preservation proof → enqueue missing deletion; never reset existing retry                | Unchanged                                                                                                    |
| `terminal-node-lifecycle-repair.ts`                                                                                     | Order bounded repair page after strict node termination proof                                  | Unchanged                                                                                                    |
| `fleet-ops/anomalies.ts:emptyNodes`                                                                                     | Report empty-node anomaly after grace                                                          | Unchanged (diagnostic, not handoff scheduling)                                                               |
| `workspace-stop.ts` and `workspace-eviction-lifecycle.ts:finalizeWorkspaceStopInNode`                                   | Exact updated_at CAS fences stop acknowledgement/finalization against a competing row change   | Unchanged                                                                                                    |
| `instant-sleeping-deletion-guard.ts`                                                                                    | Exact observed timestamp CAS when returning an automatically claimed wake target to sleeping   | Unchanged                                                                                                    |
| `acp-interaction-delivery.ts`, `vm-prompt-delivery-target.ts`                                                           | Select latest workspace for a chat, then classify delivery/wake eligibility                    | Unchanged                                                                                                    |
| `node-resource-usage.ts`, `node-resource-usage-history.ts`                                                              | Order live/history workspace results and capped history candidates; stopping is live           | Unchanged                                                                                                    |
| `operations-actions/targets.ts`                                                                                         | Resolve most recent matching workspace for an operator action                                  | Unchanged                                                                                                    |
| `operations-node-liveness.ts`                                                                                           | Rank/return workspace observations for node liveness diagnostics                               | Unchanged                                                                                                    |
| `lib/mappers.ts:toWorkspaceResponse` via workspace list/detail routes                                                   | Return modification timestamp to API/UI                                                        | Unchanged                                                                                                    |
| `debug-agent-tools.ts`, `fleet-ops/nodes.ts:getFleetNode`, `fleet-ops/entity-graph.ts`, `fleet-ops/timeline-sources.ts` | Return evidence rows / lifecycle timeline timestamps                                           | Unchanged                                                                                                    |

Excluded after inspecting predicates: active reservation/admission memory credit readers
only select running/creating/recovery; `closeOrphanedComputeUsage` excludes stopping;
eviction callbacks/finalization require active or evicted rows; sleep-intent discovery
uses `SLEEP_CLAIMABLE_WORKSPACE_STATUSES` (running/recovery), not stopping.

The backlog's historical stuck-stopping and deployment references were checked explicitly:
current `deployment-stop-recovery.ts` reads **deployment_environments.updated_at**, and
`deployment-node-cleanup.ts` orders **nodes.updated_at**. Neither reads workspace timestamps.
The current stuck/sleep repair uses snapshot `sleep_stopping_since` / `updated_at`, not
workspace `updated_at`; terminal node repair only orders workspace rows after termination
proof. These paths receive no code or timestamp-writer change.

## Verification

- Regression enters `cleanupWorkspaceForDeletion`, gets HTTP409, then drives the real
  NodeLifecycle alarm for another failed deletion at minute 29. At minute 31 the real
  handoff sweep must warm the node; before the fix it reports 0 instead of 1.
- Preserve full grace from stop acknowledgement, readiness, or creation; stopped/deleted
  states retain updated_at behavior. Repeated handoff sweep does not restart warm time.
- Separate worker controls for stale-warm, idle-orphan, and max-lifetime readers retain
  recent updated_at. Existing scheduled-node-cleanup suite covers stopped retry backoff.
- Final Workers run: 67 tests passed across 3 files (new regression + handoff + node-cleanup).
- Local specialist validation: Cloudflare ADDRESSED (legacy timestamp normalization);
  constitution PASS; test-engineer PASS; task-completion/doc-sync findings ADDRESSED.
- Full typecheck: 38 tasks passed. Full build: 19 tasks passed. Full lint/test and staging pending.
- Staging queue reserved: first after current holder, 2026-12-22 09:09 UTC.
  Archive marks the original four backlog criteria verified; the PR remains unmerged
  until staging, full validation, reviews/CI and post-merge main CI are completed.

## Next owner-approved production release

Merging does not deploy production. Never dispatch Deploy Production. After the owner
approves an installation-service release containing this PR, verify version/health, then
observe a naturally occurring failed deletion: workspaces.updated_at may advance on its
retry, but the node's `empty_node_warm_handoff` record must use stop/ready/creation activity
and persist warm_since on the first cron tick after NODE_EMPTY_WARM_HANDOFF_GRACE_MS.
Confirm the existing configured warm retention is preserved and subsequent provider
termination closes metering. Do not provision production test fixtures.
