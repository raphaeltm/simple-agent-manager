# Fix CI flakes blocking production

Test/CI-only reliability work; no public contract changes. Use existing SAM-isolated output branch; preserve unrelated config change. Staging only for product fixes, per task.

- [ ] Hosted git early 413 races Undici streaming writes: control ordering, exact 413, cap discrimination.
- [ ] Node feature npm fixture: reproduce, pin verified fixture inputs, real installer assertions.
- [ ] Idle coalescing deadline can cover first batch in same millisecond: explicit fixture precondition and controlled clock; discrimination.
- [ ] Deploy script 5s failures: measure contention for mode/path release rotation, compiler-floor rotation, release tag without identity, zero release-notes cap; bound concurrency or measured budget.
- [ ] Inspect Go teardown 50ms boundary, deferred NodeLifecycle work, request-context missing attempt; include adjacent fixes or separate PR.
- [ ] Repeated affected suites under load and discrimination evidence.
- [ ] Specialist reviews, archive fixed backlog, PR, idea notes, CI, CodeRabbit.
- [ ] Merge; ideas complete after merge; main CI/production deploy confirmation; coordinator report.

Evidence: main CI runs 49488184552 and 49495377033 attempt 1; logs only in .tmp/.
