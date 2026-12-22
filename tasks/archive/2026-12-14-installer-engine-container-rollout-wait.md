# Installer engine: wait for the container rollout before reporting a deploy complete

## Problem

Staging installations deploy through their installation services (the installer engine,
`scripts/deploy/installer-engine.ts`) since 2026-12-14. The production Actions deploy
(`.github/workflows/deploy-reusable.yml`) snapshots container rollout identities before the
deploy and runs `scripts/deploy/wait-container-rollout.ts wait` after it, so "deploy green" means
the new container image is rolled out to 100%. The engine has no such phase: a completed staging
job only means `wrangler deploy` returned, and a Cloudflare container rollout may still be in
progress. Agents verifying Instant (cf-container) behaviour right after a staging deploy can hit
the old image.

## Context

- Found while retiring `deploy-staging.yml` (task
  `tasks/archive/2026-12-14-staging-deploys-via-installation-services.md`).
- `grep -n rollout scripts/deploy/installer-engine*.ts` finds nothing.
- Interim guidance in `.agent-instructions/reference/rules/13-staging-verification-full.md`:
  check the Instant node's `agent_version` before counting a trial.

## Acceptance Criteria

- [x] The engine snapshots rollout identities before deploying the API Worker and waits for the
      rollout afterwards, with the same semantics and settings (`CONTAINER_ROLLOUT_TIMEOUT_MS`,
      `CONTAINER_ROLLOUT_POLL_INTERVAL_MS`) as `wait-container-rollout.ts`.
- [x] An engine test drives a deploy whose rollout is still in progress and asserts the job does
      not complete until it finishes (and fails on timeout).
- [x] Rule 13's full reference drops the interim caveat.

## Implementation status (2026-12-22)

Implemented together with `tasks/archive/2026-12-22-instant-baked-artifact-missing-after-deploy.md`:
`deployEngineApi` now snapshots before API publication and waits through the shared rollout gate.
Regression tests cover pending rollout, timeout, clean installation and existing engine paths.
The staging reference now describes the wait. Final staging validation passed and both tasks are archived; the historical problem/context above describes the pre-fix behavior.

Live PR #3198 validation: rollout1824/1825/1826 each completed100% before the installation service reported completion. Final integrated jobb3557a3030928d0b43b19e815c737342 completed10:24:20Z after1826 completion10:23:15Z; immediate Instant boots passed.
