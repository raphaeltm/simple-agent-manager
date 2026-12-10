# Installer production "Verify deployed version" fails with a non-JSON /health

## Problem

The "Verify deployed version" step of `.github/workflows/deploy-installer.yml` polls
`https://install.${BASE_DOMAIN}/health` for 60 s (`INSTALLER_READY_TIMEOUT_MS`) and parses JSON.
On production pushes it fails with `Installer readiness check failed; request failed: SyntaxError`:
every response the runner received was not JSON. At the same time the endpoint served correct JSON
from elsewhere (`{"ok":true,"sha":"f90ffc44…","oauthConfigured":true}`), so the deploy itself was
live. The step records only the error name, so what the runner actually received is unknown
(an edge challenge page, an HTML error, or propagation).

## Context

- 2026-12-10 14:27 UTC: main push run 48567970385 failed this way (before PR #3104); a manual
  dispatch (48568013130) then passed.
- 2026-12-10 17:0x UTC: main push run 48600108389 for #3104 (f90ffc44) failed on both attempts;
  manual production dispatch 48602781145 followed.
- Staging dispatches of the same step pass.

## Acceptance Criteria

- [ ] On a non-JSON or non-OK response the step logs status, content type, `cf-ray` and the first
      bytes of the body (the endpoint is public and carries no secrets), so the cause is visible.
- [ ] The cause is identified (for example bot protection on the production zone for runner IPs,
      or propagation) and fixed at its source, or the step retries for a justified, configurable
      deadline.
- [ ] A production push deploy passes without a manual re-dispatch.
