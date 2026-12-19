# The D1 bind-limit capacity-pool test times out under full-suite load

## Problem

`apps/api/tests/unit/routes/project-capacity-pools.test.ts:803`, "chunks catalog addition source
reads below the D1 bind limit", fails with `Test timed out in 15000ms` when the whole suite runs
with coverage on a CI runner. It passes in 4.4s when its file is run alone.

It failed main CI run
[40073253970](https://github.com/raphaeltm/simple-agent-manager/actions/runs/40073253970) on
`35f14a954` (the T4 linked-work merge), which blocks Deploy Production for whatever is on main at
the time — in that run it was the only failure out of 948 files, 946 passed, 1 skipped. A re-run
of the failed job passed.

The test is genuinely heavy: it seeds 99 cloud credentials, then drives two full app requests
(`POST .../capacity-pools/defaults/reconcile` and `PATCH .../capacity-pools/defaults`) through a
real in-memory SQLite D1. Its own 15s timeout is already an override of the default, which says
someone has met this before and raised the number rather than addressed the cost.

## Why this is worth fixing rather than re-running

A timeout flake on `main` is not a test problem, it is a release problem: it stops the production
deploy and the next agent has to decide, under time pressure, whether a red main is their fault.
That decision costs more than the fix. Raising the timeout again just moves the threshold.

## Context

Found by T4 (linked-work) while watching the post-merge production deploy for PR #2431. T4's diff
contains zero `apps/api` files and the identical API tree passed the same job on the PR head
(run 40070088890), so the failure was unrelated to that change; it was re-run once and passed. No rule covers
re-running an unrelated CI failure; the precedent is T2 doing the same thing for its own
unrelated flake earlier the same day, recorded on the `feature.linked-work` channel.

A near-identical timeout was seen the same day in
`apps/api/tests/unit/.../session-snapshot-recovery-attempt-id-migration.test.ts` during a local
full-suite run (5000ms timeout, passes in 1.65s alone), so this is likely a class rather than one
test. `tasks/archive/2026-10-22-automation-attention-card-test-flake.md` is the previous instance.

## Acceptance criteria

- [x] The bind-limit behaviour is still proven — the point of the test is that the catalog
      addition source read is chunked below the D1 bind limit, and that must not be weakened to
      make it fast.
- [x] The test no longer depends on wall-clock headroom: either the 99-credential fixture is
      built once and shared, the two full app requests are reduced to the one that exercises the
      chunking, or the chunking is asserted at the function that does it rather than through two
      HTTP round trips.
- [x] No timeout override is needed; it passes at the suite default.
- [x] Measured before and after, with the suite running under coverage, and both numbers recorded.
- [x] Check the sibling case: run the API suite with coverage and list any other test within 2x of
      its timeout, so this is fixed as a class rather than one symptom.

## Implementation (2026-12-01)

Work is grouped in SAM task 01M8RACESFMCQAVEESDRTS66PB on `sam/fix-flaky-tests-deploy-ts66pb`.

- Main at `6f6b51eb2` retains the reported cause.
- [x] Regression and mutation checks
- [x] Repeated affected-file validation: Workers20/20(800tests), unitfiles20/20(480tests), gate49/49cases
- [x] Specialist review
- [x] Normal staging deploy46612374566 executed migration-safety successfully; API/apphealth200 after API upload. Final workflow gate pending below.
- [ ] Merge, green main CI and production deploy verification

## Review and validation evidence

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3035

- Main baseline6f6b51eb2 verified before editing. CI46599628126 attempt1 failed uncertain allocation (1failed/436passed), rerun passed. Loaded local first drain-only candidate reproduced nullable errors and overwritten nextAttemptAt, identifying automatic alarm vs fixture read/write interleaving. Final fixture owns alarm delivery, observes initial real scheduling and drains actual owner work. Producer lastError is string|null and writes Error.message/String(error).
- Coverage measurements: capacity target1304.4→21.0ms; neutral transitive import target3187.7→1.7ms. Both unit files20/20 runs,24tests each. Capacity mutation exceeded actual100-bind harness ceiling (102binds); skipping graph descent fails neutral-entry test. No timeout increases.
- Gate49/49 pass. Mutations independently remove row allowance (3fail), reviewed-table scope (3fail), percent cap (6fail), nonnegative row guard (1fail), safe-integer guard (1fail). Real orchestrator regression failed pre-fix on lease1→0.
- DO mutations: suppress persisted error fails uncertain-allocation; remove fixture inFlight protection fails held-create intent equality; remove production initial alarm scheduling fails real scheduled-deadline assertion.
- Local test-engineer and constitution/doc/env reviews PASS. Task-completion review found no missing source implementation; pending evidence listed below. Root lint/typecheck/build pass.

Final unchanged source199f83f3 Worker20/20runs passed(800testexecutions). Full API coverage passed18,893tests/8skipped/0failed,1218files; slow-sibling inventory is in the capacity task. Pending release evidence is intentional: staging workflow finalHealthCheck, final-head CI, main CI and production migration step after merge. Do not mark shipped or ideas complete until production passes. Do not merge a red staging workflow without coordinator relaying Raphaël's waiver.

### Full API coverage and sibling inventory

Full API suite under coverage,2workers, concurrent Workers repetitions:18,893 passed,8 skipped,0failed (exit0). Changed targets22.67ms (capacity),2.25ms (neutral import).26cases exceeded2.5s; inspecting each explicit test/describe timeout leaves3cases within half their actual deadline:

| File                                                     | Case                                                                              | Duration | Timeout |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- | -------: | ------: |
| `unit/selfhost/analytics-selfhost-only.test.ts`          | positive control: the analytics module is flagged as self-host-only when walked   |   3991ms |  5000ms |
| `unit/selfhost/speech-selfhost-only.test.ts`             | positive control: the speech module is flagged as self-host-only when walked      |   3970ms |  5000ms |
| `unit/services/node-cleanup-direct-pool-handoff.test.ts` | carries a rejected provider create through a concurrent destroy claim and cleanup |   3086ms |  5000ms |

All three passed. Inventory is recorded for follow-up; no unrelated timeout changes were made. Other >=2.5s cases have explicit20–120s budgets and stayed below half their own timeout.

Task-completion review performed before archive: no missing source implementation. Release follow-through remains tracked in PR3035 and .do-state.md; this archive does not claim production has shipped.
