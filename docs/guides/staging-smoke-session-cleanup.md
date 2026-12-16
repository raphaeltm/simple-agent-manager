# Smoke login cleanup

`node scripts/deploy/staging-service.mjs smoke <installation>` authenticates its preflight,
then revokes and verifies that login **before** preparing Playwright or starting the suite
(`scripts/deploy/staging-service-smoke.mjs`). A failed preflight cleanup prevents the suite.
SIGINT/SIGTERM during the bounded preflight requests defer exit until cleanup completes.

Every authenticated spec in `tests/smoke` imports `test` from `fixtures.ts` and calls
`loginWithToken(context)` (`helpers/auth.ts`). The helper registers each issued cookie before
parsing the login response or navigating. The fixture's `finally` signs out every owned login
before Playwright closes the context, including failed assertions, timeouts, max-failure stops,
and ordinary runner interruption. Existing workload-identity clients can immediately call
`registerSmokeSession(context, apiUrl, setCookie)` for the same cleanup owner. Teardown errors are reported alongside the original failure.
Use the fixture's context for smoke authentication; closing a context alone does not revoke a
server session. Abrupt process death/SIGKILL or an unreachable API cannot guarantee cleanup.

`tests/smoke/helpers/session-cleanup.mjs` sends JSON `{}` to `/api/auth/sign-out`, with the API's
own Origin and only that login's cookie. It refuses non-2xx and independently checks
`/api/auth/get-session?disableCookieCache=true&disableRefresh=true` using the **original** cookie.
Only a successful JSON `null` proves absence; an empty cookie jar does not. Redirects are refused
and requests are bounded. Browser cleanup uses `SMOKE_CLEANUP_TIMEOUT_MS` (default 10 seconds per
request); fixture teardown reserves two request budgets per owned login plus one overhead budget.
Service preflight uses `STAGING_SERVICE_REQUEST_TIMEOUT_SECONDS` (default 30 seconds).
Cookies remain in process/browser memory. Never print login bodies, headers, cookies or identity,
write storage state, enable smoke traces, or upload auth-bearing artifacts. The smoke config keeps
traces off even without a deploy-check header.

## Lost-cookie limitation

The installed BetterAuth `/list-sessions` endpoint has no pagination parameters; its underlying
adapter's default selection can return only the first 100 rows. `/revoke-session` accepts a raw
session **token**, not a session ID or creation timestamp (BetterAuth `api/routes/session.mjs`).
It can target a known token without listing, but recovering it from storage or session listings
violates this task's secret-readback boundary. No supported secret-free ID/timestamp revocation
route was found. Do not query token columns, mutate D1, or revoke other sessions to compensate.

After losing a cookie, retain only sanitized creation/expiry metadata and ask the existing owner
to verify actual row absence or stored expiry against server time. Do not treat a scheduled
expiry check or browser closure as cleanup proof. The old #3116 and #3117 logins and their
observed-expiry checks remain with their original owners; this repair does not resolve them or
the separate intermittent auth-read 503 investigation.

`/token-login` accepts no per-login session cap (`apps/api/src/routes/api-tokens.ts`); its normal
auth defaults are unchanged. Existing workload-identity login uses an immutable server-side
trust TTL (`apps/api/src/routes/agent-sign-in.ts`, `services/agent-sign-in/session-cap.ts`). Use
that bounded path for ad hoc trials where available, without changing trust/owner settings or
normal session defaults. A cookie Max-Age change alone does not shorten a server session.

## Regression proof

`node --test scripts/deploy/staging-service.test.mjs` drives the service smoke entrypoint.
`pnpm exec vitest run --config scripts/quality/vitest.config.ts smoke-session-cleanup.test.ts`
runs the real smoke Playwright config, helper and context fixture against a local stateful HTTP
server. It covers success, multiple logins, failed assertions, malformed login JSON, timeout,
early stop, SIGINT, cleanup refusal, and preservation of the original failure. The fake server
requires same-origin JSON signout and retains an unrelated session as a control. No live
credential is used. Chromium and its system libraries must be installed as for other browser tests.
