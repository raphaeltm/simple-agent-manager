# Place TaskRunner objects near the D1 primary

SAM task `01MAVZ9HY0BAF1Y2RHK96T2MZ9`, idea `01MANWR095B9N30AHTHCMB40RW` (part 4). Follows PR #3310
(`tasks/archive/2026-12-27-taskrunner-start-path-round-trips.md`).

## Problem

A warm chat start waits for ~68 serial round trips, and each D1 trip from the TaskRunner costs
~150 ms while the SQL takes ~0.13 ms. The per-trip cost has never been explained. Hypothesis
(rule 39, unproven until measured): the TaskRunner object is created near the caller (Europe)
while every D1 primary is in North America (production and staging WNAM, staging2 ENAM).

- Condition: "the object is far from the D1 primary".
- Signal used for the hint: the region D1 itself reports for a primary-served query
  (`meta.served_by_region`). They diverge if a primary moves after the isolate cached it (bounded
  by the cache TTL) or the region has no matching hint (no hint then).

## Research findings

- No code passes a `locationHint`. Stubs: `services/task-runner-do.ts` `getStub` (all Worker
  RPCs), `scheduled/stuck-tasks.ts` (status probe), `services/vm-admission-wakeup.ts` (nudge).
  Only `start()` creates a new object in practice; a hint on an existing object is ignored.
- `reactivate()` (wake) reuses the original task's object, so wakes keep the placement of the
  task's first start; new tasks' wakes inherit the new placement.
- The TaskRunner uses the raw `env.DATABASE` (no session), so every TaskRunner query goes to the
  primary (`lib/d1-session.ts`: DOs keep raw bindings). Nothing to change there; replicas are out
  of scope (task step 4).
- D1 result meta reports `served_by_region`, `served_by_colo`, `served_by_primary`,
  `timings.sql_duration_ms` (workers-types `D1Meta`).
- DO location hints: `wnam enam sam weur eeur apac apac-ne apac-se oc afr me`. D1 regions
  (`WNAM ENAM WEUR EEUR APAC OC`) lowercase to a valid hint.
- Caller colo is only known in the Worker fetch handler (`request.cf.colo`); `startTaskRunnerDO`
  has 8 callers, some inside other DOs. An AsyncLocalStorage set at the fetch entry carries it
  without plumbing (null for DO-originated starts).
- Baseline medians (14 days to 2026-12-27 14:50Z, success, ms):
  - staging2 runner_start: node_selection 1430, workspace_creation 3193, workspace_dispatch 1770,
    agent_session 4356.
  - staging runner_start: 1714, 3918, 1940, 4913.

## Implementation checklist

- [ ] Admin settings: `taskRunner.locationHint` (`auto` default, `none`, or an explicit hint),
      `taskRunner.placementProbeSamples`, `taskRunner.placementProbeTimeoutMs`,
      `taskRunner.primaryRegionCacheMinutes`.
- [ ] Per-isolate derivation of the D1 primary's region (one `SELECT 1` on the raw binding per
      TTL, in-flight dedupe, failures not cached, unknown region -> no hint).
- [ ] `startTaskRunnerDO` creates the stub with the resolved hint; resolution overlaps the
      replacement-deletion check.
- [ ] Request colo carried from the Worker fetch entry (AsyncLocalStorage).
- [ ] TaskRunner placement probe on `start()`/`reactivate()` via `waitUntil`: object colo
      (`cdn-cgi/trace` on the API host), N serial `SELECT 1` wall times, D1 region/colo/primary,
      SQL time. Structured log `task_runner.placement_probe` + one `lifecycle_phase_timings`
      row (operation `runner_placement`, phase `d1_round_trip`, median ms).
- [ ] Tests: hint resolution (auto/none/explicit/unknown region/failure fail-open), derivation
      cache, stub receives hint through the real `startTaskRunnerDO`, probe records row.
- [ ] Per-leg table from the round-trip harness (D1, ProjectData DO, other DOs, VM agent,
      GitHub, Worker->TaskRunner RPCs) per phase.
- [ ] Docs: admin settings guide, phase operations comment.
- [ ] Staging: measure with `none` (before) and `auto` (after) on one installation; record
      object colo, caller colo, D1 RTT, four phase medians.
- [ ] Idea note on 01MANWR095B9N30AHTHCMB40RW.

## Acceptance criteria

- [ ] Object colo, caller colo and D1 RTT recorded for real staging starts before and after.
- [ ] Four `runner_start` phase medians before/after on the same installation; `runner_wake`
      checked.
- [ ] Per-leg table with counts per start.
- [ ] No hint when the region is unknown or the setting is `none`.
- [ ] Round-trip budget test stays green.
