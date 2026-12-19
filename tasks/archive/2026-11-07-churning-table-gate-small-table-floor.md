# Row-count gate: churning tables need an absolute floor

## Problem

The post-migration row-count gate (`scripts/deploy/d1-migration-safety.ts`) caps a churning
table's decrease at a percentage (`DEFAULT_D1_MIGRATION_CHURNING_TABLE_MAX_DECREASE_PERCENT`,
50%). On a table that holds one or two rows, any single legitimate delete exceeds it.

## Context

Deploy Production run 42414497735 (commit f8ea41c1a, #2571, 2026-11-07) was blocked with
`vm_provisioning_leases: 1 -> 0 (100.000% decrease exceeds 50% churning-table limit)`. The
migration (`capacity_pool_source_order`, additive) had applied cleanly. A task released its VM
provisioning lease between the before and after counts. Re-running the job passed because no
migration was pending.

`vm_provisioning_leases` is already listed in `DEFAULT_D1_MIGRATION_CHURNING_TABLES`: the
percentage cap alone cannot tell a one-row release from a wipe.

## Acceptance Criteria

- [x] A churning table may shrink by up to a configurable absolute number of rows (with a
      `DEFAULT_*` constant and env override) regardless of percentage; above that the
      percentage cap still applies
- [x] Business tables keep zero decrease tolerance
- [x] Tests: 1 -> 0 on a churning table passes; a large churning table losing more than the
      cap still blocks; a business table 1 -> 0 still blocks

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

Task-completion review performed before archive: no missing source implementation. Release follow-through remains tracked in PR3035 and .do-state.md; this archive does not claim production has shipped.
