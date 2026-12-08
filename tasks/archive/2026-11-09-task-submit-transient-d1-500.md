# Task submit returns 500 on a transient D1 error in project authorization

SAM idea: `01M6Z3PER77CKTAW6JMJ200X7P`.

## Problem

Concurrent `POST /api/projects/:id/tasks/submit` requests can fail with `500 INTERNAL_ERROR`
when the first D1 read, `requireProjectCapability` (`services/submit-task-implementation.ts`),
hits a transient D1 error. The diagnostics classify it correctly (`failingOperation:
project_authorization`, `causeCode: D1_ERROR`, `d1Category: d1_transient`, see
`lib/d1-error-code.ts`), but nothing retries the read or returns a retryable status. The
caller gets a generic 500 for a read-only check that would very likely succeed a moment later.

## Context

Found on staging on 2026-11-09 at 02:38:16Z while verifying queue-aware placement (task
`2026-11-08-queue-aware-workspace-placement.md`, PR #2600). Four submits were sent at once for
one project. Three failed within 20 ms of each other, all in `project_authorization`, and the
fourth succeeded. The requests failed before the task insert, so no rows were left behind.
Private request correlation remains in the SAM idea; it is omitted from public repository text. The code path is not
changed by PR #2600.

## Acceptance Criteria

- [x] A transient D1 error on the read-only authorization step is retried a bounded,
      configurable number of times before failing
- [x] If retries are exhausted, the response is a retryable status (for example 503 with
      `Retry-After`), not a generic 500
- [x] No retry happens after any effect, such as a task insert
- [x] Test: a D1 stub that fails once with a transient error and then succeeds yields a
      successful submit; a non-transient D1 error still fails immediately

## Research and implementation

- Main's shared `d1ErrorCategory` and `withDeadline` supply classification and deadline handling.
  PR #3061 retries Go HTTP reads, so it has no TypeScript D1 helper to import. Open PRs
  #3030 and #3060 have caller-specific loops; consolidation is possible when they land.
- The current REST route also authorizes before receipt handling. Both that check and
  the shared submit service check use the same specialized authorization recovery.
- [x] Add typed admin attempt/window overrides and DEFAULT_* constants.
- [x] Return sanitized 503 and Retry-After after transient recovery exhaustion.
- [x] Route tests cover both checks, four concurrent requests, real task row counts,
      terminal failures, insert/post-insert failure controls, maximum attempts and deadline/late success.
- [x] Record budget arithmetic in the submit contract and admin guide.
- [x] Complete local specialist review (all PASS); quality checks tracked below.
- [ ] Deploy staging; submit real task, confirm starts and promptly delete test VM.
- [ ] Merge, monitor production deployment and basic smoke; query submit errors in bounded window.
- [ ] Link PR on SAM idea and complete idea only after shipment.

## Validation

Original implementation failed exactly the two transient-then-success route tests and
exhaustion503 test; all 30 controls passed. Current route suite: 42/42 passed.
Baseline lint23/23 and typecheck38/38 passed. Further validation/release evidence follows.

Review caught and fixed keyed REST recovery: the second authorization check can follow
receipt reservation. A typed authorization-outage rejection now releases that receipt
before task effects, permitting safe same-key retry. The route test also replays the
successful receipt and confirms exactly one task/runner start.

All local reviews PASS: Cloudflare/security; test engineer; completion/constitution/docs.
The archive move records implementation completion; staging and shipment remain explicit
release gates below and in the PR. No claim of production shipment is made yet.
