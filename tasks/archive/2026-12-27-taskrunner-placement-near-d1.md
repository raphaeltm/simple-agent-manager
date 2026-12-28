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

- [x] Admin settings: `taskRunner.locationHint` (`auto` default, `none`, or an explicit hint),
      `taskRunner.placementProbeSamples`, `taskRunner.placementProbeTimeoutMs`,
      `taskRunner.primaryRegionCacheMinutes`.
- [x] Per-isolate derivation of the D1 primary's region (one `SELECT 1` on the raw binding per
      TTL, in-flight dedupe, failures not cached, unknown region -> no hint).
- [x] `startTaskRunnerDO` creates the stub with the resolved hint; resolution overlaps the
      replacement-deletion check.
- [x] Request colo carried from the Worker fetch entry (AsyncLocalStorage).
- [x] TaskRunner placement probe on `start()`/`reactivate()` via `waitUntil`: object colo
      (`cdn-cgi/trace` on the API host), N serial `SELECT 1` wall times, D1 region/colo/primary,
      SQL time. Structured log `task_runner.placement_probe` + one `lifecycle_phase_timings`
      row (operation `runner_placement`, phase `d1_round_trip`, median ms).
- [x] Tests: hint resolution (auto/none/explicit/unknown region/failure fail-open), derivation
      cache, stub receives hint through the real `startTaskRunnerDO`, probe records row.
- [x] Per-leg table from the round-trip harness (D1, ProjectData DO, other DOs, VM agent,
      GitHub, Worker->TaskRunner RPCs) per phase.
- [x] Docs: admin settings guide, phase operations comment.
- [x] Staging: measure with `none` (before) and `auto` (after) on one installation; record
      object colo, caller colo, D1 RTT, four phase medians.
- [x] Review fixes: the shared region lookup joins under each start's own deadline
      (`joinSharedFlight`) and gives no hint when slow or abandoned; tests for the hung lookup,
      expired-cache-then-failure, request-scoped facades, unreadable settings, probe log contents,
      unreadable colo and the wake probe; `runner_placement` listed as a project operation.
- [x] Idea note on 01MANWR095B9N30AHTHCMB40RW.

## Acceptance criteria

- [x] Object colo, caller colo and D1 RTT recorded for real staging starts before and after.
- [x] Four `runner_start` phase medians before/after on the same installation; `runner_wake`
      checked.
- [x] Per-leg table with counts per start.
- [x] No hint when the region is unknown or the setting is `none`.
- [x] Round-trip budget test stays green.

## Result (staging2, 2026-12-27, build 29fb49383)

The cost is distance. Measured on staging2 (`sammy2.party`, D1 primary ENAM), caller in Paris
(the SAM workspace running the test calls the API through Cloudflare CDG), test user
`staging2-test-user`, project `test-project`, Claude Code agent, warm node reuse.

|                                      | `locationHint=none` (before) | `locationHint=auto` (after)  |
| ------------------------------------ | ---------------------------- | ---------------------------- |
| Caller colo                          | CDG                          | CDG                          |
| TaskRunner object colo               | CDG, CDG, LHR                | ATL, MIA, ATL, ATL, EWR, EWR |
| Location hint / source               | none                         | `enam` / `d1-primary`        |
| D1 primary region / serving colo     | ENAM / ORD                   | ENAM / ORD                   |
| D1 SQL time per trivial query        | 0.2-0.3 ms                   | 0.2-0.3 ms                   |
| Trivial D1 round trip, probe medians | 93-142 ms (median ~113)      | 28-100 ms (median ~38)       |

So one D1 round trip from a runner placed near a European caller costs ~110 ms of network
(Paris to Chicago and back), and the SQL itself is 0.2 ms. The remaining ~40 ms after the move is
ATL/EWR/MIA to ORD plus the D1 front end.

`runner_start` phase medians, same installation and build, success only (ms):

| Phase                                 | Before (n=5, 15:34-15:41Z) | After (n=6, 15:43-15:52Z) | Change |
| ------------------------------------- | -------------------------- | ------------------------- | ------ |
| node_selection                        | 2279                       | 1242                      | -45%   |
| workspace_creation                    | 2244                       | 863                       | -62%   |
| workspace_dispatch                    | 1692                       | 1128                      | -33%   |
| agent_session                         | 3889                       | 2647                      | -32%   |
| Four-phase total                      | 10104                      | 5880                      | -42%   |
| workspace_ready (VM-bound, unchanged) | 27114                      | 27057                     | 0%     |

What may have got worse (estimated, not measured): each leg the runner crosses that is not D1
is likely about 100 ms longer for a European caller, judging by the D1 distance. A start has 8
ProjectData waves, 3 VM agent waves and 4 GitHub waves, from
`tests/workers/task-runner-start-legs.test.ts`. The Worker-to-TaskRunner `start` RPC also crosses
the ocean once, and it is not in the four-phase total because `runner_start` phases begin inside
the runner. The 58 D1 waves each got ~75 ms shorter; the measured net is the -4.2 s above. VM
agents on staging2 run in GCP; their location was not changed.

### Per-leg serial waves on a warm fresh start

| Phase              | D1  | ProjectData | VM agent | GitHub | Waves |
| ------------------ | --- | ----------- | -------- | ------ | ----- |
| node_selection     | 11  | 0           | 0        | 0      | 11    |
| workspace_creation | 18  | 3           | 0        | 4      | 25    |
| workspace_dispatch | 9   | 0           | 1        | 0      | 10    |
| workspace_ready    | 3   | 0           | 0        | 0      | 3     |
| agent_session      | 17  | 5           | 2        | 0      | 24    |
| Total              | 58  | 8           | 3        | 4      | 73    |

Worker-to-TaskRunner: one `start` RPC per start; the callback RPCs (`advanceWorkspaceReady`,
`notifyWorkspaceBuildStarted`) are not on the runner's serial path.

### Wake (`runner_wake`)

One sleep-then-prompt wake with `auto` (task `01MAW37SF70T7X5Z7ZEGA3H3DH`, 15:54Z): the wake
reached the same runner object (IAD, created by the start with hint `enam`), the wake probe wrote
a `runner_placement` row (median 32 ms, round trips 59/30/32 ms) and all five `runner_wake` phases:
node_selection 1459, workspace_creation 1409, workspace_dispatch 1390, workspace_ready 27074,
agent_session 59659 ms (agent session restore from the snapshot, VM-bound). `callerColo` is null
on a wake because durable delivery, not a Worker fetch, drives it. No `none` wake was measured, so
there is no before/after for wakes; a wake reuses the start's object, so it inherits the start's
placement.

### Notes

- The default agent on staging2 (`opencode`) has no model credential for `staging2-test-user`
  (`agent_sessions.error_message = 'Agent failed: model_provider_credential_missing'`), so its
  tasks fail as `agent_prompt_failed` after the runner finished. That is configuration, not this
  change; the measurement used `agentType: claude-code`.
- Replica reads: not done (task step 4). A follow-up would be read-only, non-authority reads in
  the start path that tolerate replica lag (for example the repository/installation reads in
  workspace_creation); guard and authority reads must stay on the primary.
- `tasks/backlog/2026-12-27-taskrunner-start-path-round-trips-follow-ups.md` was left unchanged.
