# Admin/Runtime performance audit: "Could not verify your session" mid-run on staging

## Problem

The opt-in smoke spec `tests/smoke/admin-runtime-performance.spec.ts` fails on staging
(`sammy.party`). Partway through its rapid walk of admin routes at 375 px, the app shows
"Could not verify your session. Try again to continue to this page." (button "Retry session
verification") instead of the page, so the readiness locator times out. Earlier routes in the
same run load.

## Context

- Found 2026-12-14 while verifying the staging cutover (task
  `tasks/archive/2026-12-14-staging-deploys-via-installation-services.md`, PR #3126).
- Run 1 failed at `/admin/settings` ("Runtime settings"). Run 2 failed at
  `/admin/infrastructure` ("Refresh machine list"). Both used
  `SAM_PERFORMANCE_AUDIT=true node scripts/deploy/staging-service.mjs smoke staging -- admin-runtime-performance.spec.ts`
  with the staging smoke token (superadmin).
- The deployed commit (59bd88b) changes no app code relative to `main`, so this is main's
  behaviour. The regular smoke suite passed in the same session (12 passed, 1 skipped).
- Hypotheses to check, in order: (1) a rate limit on `/api/auth/get-session` (or the session
  verification path) hit by many page loads in a short window; (2) a session-verification timeout
  under load; (3) a stale-session cache in the web client. Read the API logs for the run window
  (2026-12-14 ~04:14Z and ~04:16Z) before changing code.

## Acceptance Criteria

- [ ] Root cause named with log or D1 evidence.
- [ ] Either the app no longer shows the session-verification error during normal rapid
      navigation, or the audit is paced to stay within a documented limit.
- [ ] The audit passes on staging through `staging-service.mjs smoke`.

## Related

- `2026-11-18-staging-auth-read-unavailable-diagnostics.md`: the same "session verification
  unavailable" symptom (HTTP 503 `AUTH_UNAVAILABLE`) on staging. The wrapped error hides whether a
  timeout, an admin-settings read or a rate limit caused it. Check that item's diagnostics before
  adding a separate fix (linked by the 2026-12-14 reconciliation).
