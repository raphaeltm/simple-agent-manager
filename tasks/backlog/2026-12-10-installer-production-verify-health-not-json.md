# Installer production "Verify deployed version" fails with a non-JSON /health

> **Reconciliation 2026-12-28:** #3176 made the check detect a security challenge, log the status,
> content type and `cf-ray`, and use a configurable deadline
> (`apps/installer/scripts/check-live.mjs:57-128,142`). Still open: logging the first bytes of the
> body, and a production push deploy that passes without a manual run.

## Problem

The "Verify deployed version" step of `.github/workflows/deploy-installer.yml` polls
`https://install.${BASE_DOMAIN}/health` for 60 s (`INSTALLER_READY_TIMEOUT_MS`) and parses JSON.
On production pushes it fails with `Installer readiness check failed; request failed: SyntaxError`:
every response the runner received was not JSON. At the same time the endpoint served correct JSON
from elsewhere (`{"ok":true,"sha":"f90ffc44…","oauthConfigured":true}`), so the deploy itself was
live. The step records only the error name, so what the runner actually received is unknown
(an edge challenge page, an HTML error, or propagation).

## Context

- Persistent, not intermittent, and production-only: every production installer deploy from a
  `main` push since at least 2026-11-27 (runs 46006049678, 48567970385, 48600108389 twice, and
  production dispatch 48602781145) passed "Deploy isolated installer and configure OAuth" and failed
  only this step. The last passing production push was 2026-11-20 (44653991994).
- Staging (`sammy.party`) runs of the same step pass, including the re-pin dispatch 48600130830.
- From outside GitHub Actions the endpoint returns `200 application/json` with the deployed commit,
  so a likely cause is the production zone answering GitHub runner IPs with a non-JSON page
  (a security challenge) — unverified until the step logs what it received.

## Acceptance Criteria

- [ ] On a non-JSON or non-OK response the step logs status, content type, `cf-ray` and the first
      bytes of the body (the endpoint is public and carries no secrets), so the cause is visible.
- [x] The cause is identified (for example bot protection on the production zone for runner IPs,
      or propagation) and fixed at its source, or the step retries for a justified, configurable
      deadline.
- [ ] A production push deploy passes without a manual re-dispatch.
