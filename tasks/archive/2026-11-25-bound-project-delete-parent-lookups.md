# Bound parent lookups in project deletion

## Problem and research

Project deletion still scans unrelated FK children after the earlier task/event index correction. The real route deletes profiles and the project as well as tasks/events. Its regression currently examines only task/event DELETE plans, omitting other issued statements. Read-only production analytics and attribution stay in private SAM records; public verification uses synthetic data only.

## Preflight

Business-logic-change and docs-sync-change. Trace: authenticated project delete → ownership/capability check → atomic D1 mutation batch → FK actions → asynchronous R2 cleanup. Prefer additive indexes on evidenced scans. Preserve all ownership, cascade, SET NULL, scheduler and secret-expiry semantics. No retries or new infrastructure.

## Checklist

- [x] Attribute the costly operation with private evidence and document any remaining attribution gap in SAM.
- [x] Reproduce through the actual route, shipped migration chain, foreign keys, indexes and realistic unrelated history.
- [x] Expand the existing regression to every relevant issued DELETE and prove it fails before correction.
- [x] Add the smallest supported additive indexes, matching canonical schema where applicable.
- [x] Verify clean install and populated upgrade preserve data and FK actions.
- [x] Verify unrelated access, ownership, secret expiry and scheduler completion/fairness.
- [x] Run quality checks and independent local specialist reviews.
- [x] Deploy to staging and perform bounded reproduction with concurrent session verification; clean fixtures.
- [x] Complete CI and CodeRabbit review, merge, production deploy and read-only health/version smoke.

## Acceptance

The causal operation or remaining observability blocker is stated honestly in private SAM. Regression fails before and passes after, bounded correction retains correctness and normal scheduling, staging sessions remain available, and production basic smoke passes. Public artifacts contain no raw incident evidence.

## References

Rules 02, 31, 35, 62 and 69. Existing project-delete-cascade-cost route test. Cloudflare D1 query-insights and query-plan documentation.

## Validation so far

Four route tests pass on the full shipped chain. Omitting migration 0271 makes the expanded real-route regression fail on profile child scans. The fixture includes 650 target tasks, 1,000 sibling tasks, 40 profiles, 40 triggers, 1,000 executions, 5,000 summaries and 30,000 chunks, with profile and skill SET NULL controls. A populated upgrade preserves all table row counts and FK definitions. Independent review finds 81 cascade-parent plans without scans; dropping any one new index independently restores a scan. Root lint and typecheck pass. Staging, remaining quality checks, CI/review and production gates remain pending.

Full-suite validation found a historical catalog fixture applying every later migration while deliberately omitting the catalog-table creation migration. Defer the new dependent index migration alongside that omitted migration, then apply both in dependency order. The three catalog-chain tests pass after the fixture correction, which independent test review also passed. Application code and migration semantics did not change.

Local validation completed: root lint (23 packages), typecheck (38 packages), build (19 packages); full tests had one historical-fixture failure, corrected and its three-case rerun passed. The other 18,726 API tests and all other package tests passed. Focused deletion/cron/isolation/secret-expiry tests: 52 passed. Both independent specialist reviews pass. Live/release evidence is maintained in the PR body as those gates finish.

## Release continuation — 2026-12-08

Returned to active while required release gates remain incomplete. Original PR #3010 and branch history are preserved. Current-main integration retains the exact 0271 migration, project-delete route and route regression source. Staging2's applied ledger records `0271_project_deletion_foreign_key_indexes.sql` as id 291 on November 25; the ordering guard now preserves precisely the four applied 0271 filenames and still rejects extra or replacement files.

The original bounded real deletion, overlapping session verification and authenticated Playwright acceptance remain valid feature evidence for the unchanged correction. The old shared runner-health prerequisite is resolved by #3014. A normal green final-head staging deployment, current-head CI and release reconciliation are still required; no production deployment is authorized by this continuation.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3010 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 2 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3010's description and comments, not re-run here.
