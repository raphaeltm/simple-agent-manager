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
- [ ] Staging deploy, authenticated real API save with exact next fire time and latency, delete fixture.
- [ ] Ready PR, CI and best-effort CodeRabbit review, merge, deployed production SHA and sweep-log smoke.
- [ ] Note PR URL on idea; complete idea only after successful production deployment; report coordinator.

## Release notes

Production deployment may have an unrelated final runner health-check failure (#3014); independently verify Upload outcome and the live version before judging deployment. Preserve that distinction in reporting.

## Validation evidence (in progress)

97/97 package tests pass in two files; lint/typecheck/build pass. Initial old-code regression run failed nine targeted cases. Final local correctness reviewer compared 210 cases with a minute-by-minute Intl oracle, zero mismatches; constitution/doc/completion review passed implementation, release gates pending. Production read-only audit: 9 non-UTC cron triggers, none with month/DOM restrictions and no corresponding errors since November 24; zero database writes. PR #3033: https://github.com/raphaeltm/simple-agent-manager/pull/3033.

Parser extracted without behavior change to keep cron-utils under 500 lines (455); cron-parser is 161 lines. Package checks, file-size/context-budget checks and independent extraction delta review pass. Work-budget guard is discriminating: temporarily relaxing the cap makes its targeted regression fail; restored implementation passes. Full repository validation, staging and deployment remain pending.

All-IANA manual smoke: all 418 runtime-supported IANA zones × yearly/monthly/day31 schedules passed (1,254 cases). Sonar complexity finding addressed by extracting shared day matching and time-of-day advancement; delta review passed with another 216 minute-oracle cases and no mismatches.

Full local suite passed: 29,557 tests (API 18,880 tests in 1,214 passing files; 4 files and 8 tests skipped), plus root lint/typecheck/build. Codex PR review completed with no findings. Sonar reports zero code issues; its migration-data duplication match on the transition test tuples is addressed by one-line fixture rows (named records also falsely matched adjacent rows), with all ten cases verified identical. Staging and production verification remain pending.
