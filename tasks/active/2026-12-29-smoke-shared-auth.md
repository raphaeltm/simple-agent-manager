# Staging smoke signs in once

## Problem and research

The standard staging command starts `tests/smoke`, with a separate CLI token preflight.
The clean default count is nine sign-ins: preflight one, Amp one, dashboard two,
navigation two, settings three. The optional performance audit adds one. No selected
test needs a secondary identity. The referenced web staging helpers are separate suites.
`DEFAULT_RATE_LIMIT_TOKEN_LOGIN` is 20, IP scoped, with fixed 3600-second windows.

## Design and preflight

Classes: cross-component-change, security-sensitive-change, docs-sync-change.
Trace: staging CLI -> login endpoint -> Playwright APIRequestContext storageState ->
Playwright browser contexts across specs -> CLI finally revokes the owned server session.
Use the existing session cleanup and Playwright's native storageState. No new dependency.
Keep the login helper's standalone path for direct specs, and preserve the dashboard's
post-login assertions and unauthenticated navigation. Never share a session across runs.

The CLI is the single session owner and children only borrow state. Failure, cancellation,
or browser preparation failure must revoke the owner session and remove private state.
Behavioral subprocess tests cover the lifetime, worker restarts, isolation and secret canaries;
no concurrent ownership protocol or new distributed state requires a TLA+ model.
Workload identity uses the existing exchange endpoint, once, before the child, never passes
its token to specs, and never falls back to another identity on refusal.

## Checklist / acceptance

- [x] Preserve a before-change suite for real sign-in counting.
- [x] Replace separate preflight and per-test sign-ins with one native storageState per run.
- [x] Support stored-token and workload-identity authentication without changing limits.
- [x] Keep unauthenticated checks empty and preserve sign-in coverage.
- [x] Secure state files; no credentials/identity in outputs or artifacts; revoke on all exits.
- [x] Behavioral tests prove cross-spec reuse, retry/restart reuse, cleanup and 429 stop.
- [ ] Run lint, types, relevant tests and builds; independent specialist reviews.
- [ ] Queue for staging only; capture real before/after counts and two passing runs in one hour.
- [ ] Verify workload identity on staging if trusted; otherwise ask coordinator for staging2 slot.
- [ ] Attach sanitized staging evidence, finish CI/CodeRabbit, send coordinator checks summary.
- [ ] Await coordinator's explicit merge authorization.

## References

`tests/smoke/helpers/auth.ts`, `tests/smoke/fixtures.ts`,
`scripts/deploy/staging-service-smoke.mjs`, rule 13 full reference, rule 59.

## Local verification

29 tests passed across five quality files: native shared authentication, existing session
cleanup (success, multiple logins, cancellation and failures), trace privacy, deploy-check
headers, and staging-service tooling (the latter runs 20 node:test cases). Targeted ESLint
also passes. Full lint/types/tests/builds and independent reviews are in progress.

Staging proof and all release gates remain pending. A local HTTP server substitutes the
remote login/session service; native Playwright cookie serialization, Chromium contexts,
cross-spec reuse and worker restart are real. Live credential trust remains to be verified.
