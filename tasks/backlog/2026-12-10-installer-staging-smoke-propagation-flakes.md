# Installer staging smoke fails on workers.dev propagation

## Problem

The "Verify and clean up staging bootstrap" step of `.github/workflows/deploy-installer.yml`
(`apps/installer/scripts/staging-smoke.ts`) fails intermittently even when the uploaded service is
correct. Its readiness loop only waits for one good `/health` + 401 pair; the next requests
(`POST /claim`, then the authenticated `GET /`) can still land on an edge that has not received the
new `*.workers.dev` script and get Cloudflare's own 404 page (19,984 bytes, not the service's
branded 404) or a 500. The smoke then fails with "Owner handoff failed" or "Authenticated
bootstrap landing failed" and prints no status, so the cause is invisible in CI logs.

## Context

Found 2026-12-10 while verifying PR #3103 (installation service bundled from TypeScript). A/B run
against the staging account, alternating uploads through the same `provision()` path:
old `main` worker.js passed 0/6, the new bundle 3/6. Every failure was edge-level (health=404/500
before propagation, or the Cloudflare 404 page on claim/landing); none was a service response.
Earlier history shows the same class at other steps ("health=404, anonymous=500", "Bootstrap
propagation timed out").

## Acceptance Criteria

- [ ] The smoke treats Cloudflare's edge 404/5xx (not the service's own responses) on claim and
      landing as not-yet-propagated and retries within a bounded, configurable deadline, without
      hiding a real auth regression (a service 401/403 on claim must still fail immediately).
- [ ] On failure it logs the status code and `cf-ray` of the failing request (never the cookie,
      recovery value or body).
- [ ] A unit test in `apps/installer/tests/staging-smoke.test.ts` covers: edge 404 then success
      (passes), service 403 on claim (fails at once), persistent edge 404 (fails at the deadline).
- [ ] The root cause of `health=500` on a freshly uploaded service (seen on 2026-11-06, deploy run 42205126502) is identified, or is shown to be propagation. Moved here from
      `2026-11-06-installer-smoke-real-consent-scopes-and-flakes.md` (2026-12-14 reconciliation).
