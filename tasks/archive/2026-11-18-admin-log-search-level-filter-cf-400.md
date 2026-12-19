# Admin → Logs search with a level filter returns 502 (Cloudflare Observability 400)

## Problem

`POST /api/admin/observability/logs/query` with a non-empty `levels` filter (for example
`["error"]`) returns `502 CF_API_ERROR` because the Cloudflare Workers Observability telemetry API
answers `400`. The same request without `levels` returns `200` with log rows. The API's error
message truncates Cloudflare's response body, so the rejected field is not visible from the client.

## Context

Found 2026-11-18 on staging2 while verifying PR #2889 (L20). That PR changed only the credentials
check in `apps/api/src/services/worker-log-query.ts` (`hasCloudflareAccountApi`); the query
building in `queryCloudflareLogs()` (`apps/api/src/services/observability-logs.ts`) is unchanged,
so this predates it. The Admin → Logs level chips send exactly this shape.

## Acceptance Criteria

- [x] Reproduce against the real API and identify the rejected filter shape (log the Cloudflare
      error body server-side, untruncated, without secrets)
- [x] Level-filtered searches return 200 on staging
- [x] A contract test pins the level filter's request shape to what the API accepts

## Research and implementation (2026-12-15)

- Official contract: https://developers.cloudflare.com/api/observability/telemetry/methods/query/
  (`parameters.filters`: `in` uses comma-separated scalar values; `value` is string/number/boolean).
- Real staging account probe: old array returns 400, diagnostic path
  `parameters.filters[0].value` rejects an array. A scalar with the old
  `$workers.event.level` key returns 200 but zero rows. `$metadata.level` with
  `error` returns error rows; `error,warn` returns matching rows.
- Authenticated staging2 route reproduced: no levels 200, single/multiple levels 502.
- Caller path: `LogViewer` level chips → `useAdminLogQuery` → admin observability
  route/schema → `queryWorkerLogs` → `queryCloudflareLogs` → CF telemetry query.
  Operations worker-log queries share the service and receive the same correction.
- Fix uses `$metadata.level`, `operation: in`, `type: string`, comma-separated value.
  Other filters, pagination, limits and unfiltered queries retain their request shape.
- Complete upstream rejection is logged server-side after exact credential, nested
  sensitive-key and secret-pattern redaction. Client detail stays bounded and redacted.

## Implementation checklist

- [x] Reproduce real API failure and consult official contract before editing
- [x] Correct key and scalar membership encoding
- [x] Pin single/multiple level combinations and unfiltered control in contract tests
- [x] Prove contract tests fail against the original implementation (3 failed, 26 passed)
- [x] Add full rejection logging with credential redaction and error-path tests
- [x] Complete local validation and specialist reviews
- [x] Deploy and verify staging2 API and real Admin Logs chips
- [x] Prepare verified task for archive in the PR; track merge/deploy/smoke in the PR release record

## Post-mortem

What broke: selecting a log level caused a 502, while unfiltered searches worked.
Root cause: the existing telemetry adapter encoded `in` as a JSON array and queried
an absent level key. Its test copied those assumptions; the client truncated the
validation issues after the echoed request prefix.
Class: mock-hidden external API contract mismatch.
Process fix: contract assertions now pin the documented and live-verified scalar
shape and metadata key, including combinations and an unchanged unfiltered control.
Full sanitized rejection diagnostics retain schema issue paths for future failures.
No external setup, permission, public API, environment or UI changes are required.

## Verification

- Root lint: 23 tasks passed. Typecheck: 38 tasks passed. Build: 19 tasks passed.
- Targeted adapter/admin suites: 3 files, 88 tests passed; service suite independently
  passed 32 tests in Cloudflare/test-engineer and security reviews.
- Contract discrimination: original implementation fails 3 cases; wrong-key-only
  mutation fails 3 with 29 passing controls. Removing the server log fails 2 logging
  cases with 30 passing controls. All mutations restored.
- Full workspace run: 40/41 tasks passed; API reported 19,227 passing tests, 8 skipped,
  and one unrelated 5-second timeout in agent-credential-setup-native-vertical.
  The affected file passed all 12 tests in a separate serialized retry. Initial concurrent installer timeouts
  passed in a serialized retry (127 tests). CI full ready run 49508535653 passed.
- Local Cloudflare/test-engineer, security-auditor and task-completion reviews passed
  implementation checks. No unresolved code findings. CodeRabbit label request's
  workflow 49508546328 had startup_failure; bot status said Review skipped. Codex
  review completed without findings; Sonar quality gate passed.
- Staging2 service job 4942c65f90f4cb8c46b89cae2eefc004 deployed runtime commit
  4b9df8b31b29d0822bff8b832166341dd532572c, completed 2026-12-15 09:45:14 UTC.
- Authenticated API cases all returned 200: unfiltered (100 rows), error (38),
  error+warn (100), error+script (25), error+warn+script+search (18).
  Every returned level matched the requested selection.
- A deliberately invalid timeframe caused a CF rejection; the real server log
  retained a 1,347-byte diagnostic with issue paths and timeframe information.
- Real UI at 1280px: clicked Error and Apply (42 matching rows), added Warn and
  Apply (100 matching rows), then script/search filters (23 matching rows).
  Real UI at 375px: clicked Error and Refresh (42 matching rows), added Warn and
  Refresh (100 matching rows). All searches returned 200; no page exceptions.
  The setup wizard and GitHub notice were dismissed using normal controls.
- Staging service smoke: 12 passed, 1 intentionally skipped opt-in performance audit.
  Dashboard, projects and settings navigation passed. No VMs provisioned.

## Adjacent issues tracked separately

Existing mobile Apply/Refresh overlap makes Apply inaccessible at 375px; the
exposed Refresh control applies level selections. Existing first-Apply stale text
filters require another refresh. These are unrelated to the backend CF rejection,
with no UI code changed here. Tracked as SAM ideas 01M9WHYRQXZWV2AEA2XJJ9TE53
(mobile overlap) and 01M9WHYR34ZYGG65C8TJ8HRVXK (stale text filters).

## Release tracking

PR #3142 records final CI/review gates and the post-merge production deployment and
basic health smoke. The task is archived with the verified implementation; task
completion waits for the production release record. Any commit after staging
verification that only archives this record leaves the tested runtime unchanged.
