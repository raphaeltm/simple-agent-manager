# Bounded timezone-aware cron next-fire search

## Problem and acceptance

Yearly/monthly non-UTC cron searches repeat the same month jump up to 1,051,200 times, exhausting Worker CPU on trigger save and scheduled advancement. Fix idea 01M7JSC8YPHKQ57Y7AJ2KQBP4X through production, with exact timezone regression tests and bounded work, read-only production trigger inspection, real staging API create/delete, and deployed-version/log checks.

## Preflight and research

- Classification: business-logic-change. Public three-argument calls remain compatible; dependency-free packages/cron remains free of environment and runtime I/O.
- Root cause: buildDateInTimezone infers a full date difference from day/month comparisons. January 1 UTC formats as December 31 in New York; its correction goes backwards and the next month jump repeats.
- Flow: services/trigger-create.ts:createTrigger and routes/triggers/crud.ts update -> packages/cron:cronToNextFire -> persisted nextFireAt; scheduled/cron-triggers.ts advancement uses the same function once per selected occurrence (sweep default 5).
- Existing 40 package tests, lint and typecheck pass; only one non-UTC daily case existed. Offset changes also allow local jumps to skip a repeated hour or cycle in a spring gap.
- Retain existing parser, calendar jumps and two-year search horizon. Use full calendar timestamp subtraction, one formatter per call, UTC minute traversal near offset transitions, strict progress, independent configurable work bound, and fast impossible calendar rejection respecting DOM/DOW OR.
- No new library, database, network call, or deployment configuration. Tests/task notes document the corrected behavior; user-facing cron syntax remains unchanged.
- Relevant lessons: rules 39 (debug existing system), 59 (reuse canonical implementation), 62 (real entrypoint and discriminating regression), 81 (work/throughput arithmetic); tasks/archive/2026-11-04-cron-advancement-recovery.md isolates advancement failures but did not cover this pure-function loop.

## Checklist

- [x] Inspect code/callers and baseline package checks.
- [x] Read-only production D1 restricted non-UTC trigger audit and error search.
- [x] Correct date-boundary conversion and DST progress with independent work budget.
- [x] Exact timezone x schedule matrix, DST/fold/skipped-date controls, impossible schedule and budget tests; prove regression fails before fix.
- [x] Relevant lint/typecheck/test/build and specialist reviews, completion validation.
- [x] Staging deploy, authenticated real API save with exact next fire time and latency, delete fixture.
- [x] Ready PR, CI and best-effort CodeRabbit review, merge, deployed production SHA and sweep-log smoke.
- [x] Note PR URL on idea; complete idea only after successful production deployment; report coordinator.

## Release notes

The original runner Health Check failure was resolved by #3014. Current-head staging and production workflows passed, including final health and deployed-commit checks.

## Validation evidence

97/97 package tests pass in two files; lint/typecheck/build pass. Initial old-code regression run failed nine targeted cases. Final local correctness reviewer compared 210 cases with a minute-by-minute Intl oracle, zero mismatches; constitution/doc/completion review passed implementation, release gates pending. Production read-only audit: 9 non-UTC cron triggers, none with month/DOM restrictions and no corresponding errors since November 24; zero database writes. PR #3033: https://github.com/raphaeltm/simple-agent-manager/pull/3033.

Parser extracted without behavior change to keep cron-utils under 500 lines (455); cron-parser is 161 lines. Package checks, file-size/context-budget checks and independent extraction delta review pass. Work-budget guard is discriminating: temporarily relaxing the cap makes its targeted regression fail; restored implementation passes. Full repository validation and release verification are recorded below.

All-IANA manual smoke: all 418 runtime-supported IANA zones × yearly/monthly/day31 schedules passed (1,254 cases). Sonar complexity finding addressed by extracting shared day matching and time-of-day advancement; delta review passed with another 216 minute-oracle cases and no mismatches.

Full local suite passed: 29,557 tests (API 18,880 tests in 1,214 passing files; 4 files and 8 tests skipped), plus root lint/typecheck/build. Codex PR review completed with no findings. Sonar reports zero code issues; its migration-data duplication match on the transition test tuples is addressed by one-line fixture rows (named records also falsely matched adjacent rows), with all ten cases verified identical. Staging and production verification passed as recorded below.

## Final release verification — 2026-12-08

- PR #3033 merged at 15:21:35 UTC as `692e5cea82025dcd966c458a54552e8a07792228`. Exact-head PR CI, E2E and main CI passed; Codex review had no findings, Sonar zero issues. CodeRabbit skipped automatic review; the earlier trusted request failed HTTP 401 and the best-effort wait ended under policy.
- [Staging deployment](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48085500521) passed, including Health Check and smoke tests. Real Playwright authentication/navigation passed with zero page errors. API yearly New York create returned `2027-01-01T14:00:00.000Z` in 552 ms; Auckland monthly update returned `2026-12-31T20:00:00.000Z` in 523 ms; Lord Howe day-31 update returned `2026-12-30T22:00:00.000Z` in 500 ms. Fixture deletion returned HTTP 200 in finally.
- Staging lease release succeeded; holder absence and the next task's turn were independently confirmed, and that task was notified. No VM/workspace/session fixtures were provisioned.
- [Production deployment](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48096561935) passed. Cloudflare independently confirmed the exact merge commit at 100%, Worker version `e10c1780-34fc-44c3-8fcf-38e7292d5a69`, deployed 15:57:53 UTC. Production health was healthy at 16:10:28 UTC.
- Narrow production Worker-log and platform-error searches from 16:00 UTC through verification returned zero `cron_sweep.advancement_failed` entries; scheduled invocations were observed at 16:07–16:09. This is a bounded basic smoke. The prior read-only production audit found no restricted non-UTC trigger; the real schedule scenarios were verified on staging. No production fixture lifecycle was run.
- The source idea received the PR/release evidence and was completed only after production verification.
