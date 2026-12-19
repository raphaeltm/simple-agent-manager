# Cut staging deploys over to the installation services

SAM task 01M9S9REC2RZ4GY2MJ84KQ8R6Y (dispatched by 01M9EDM2BDMJGBGPHPS9NXJTKK).

## Problem

Both staging installations (`staging`, `staging2`) now have their own installation service in
staging mode, and `scripts/deploy/staging-service.mjs` drives reserve/deploy/smoke/release end to
end. The GitHub Actions staging path (`deploy-staging.yml` + the GitHub-deployments lease queue)
still exists and is what every rule and `/do` Phase 6 tell agents to use. Two deploy paths into
one installation can overwrite each other; the Actions one must go.

## Research findings

- `scripts/deploy/staging-services.json` has `serviceOrigin: null` for both installations; the
  tool needed `STAGING_SERVICE_ORIGIN` overrides.
- `deploy-staging.yml` is the only caller of `deploy-reusable.yml` besides `deploy.yml`
  (production). Production never passes `environment: staging`, `installation` or `use_shared_engine`.
- Staging-only steps in `deploy-reusable.yml` that nothing else reaches: "Deploy staging fake AI
  upstream" (`inputs.environment == 'staging'`; the installer engine runs the same script in its
  own `fake-ai-upstream` phase) and the non-production "Health Check".
- Kept in `deploy-reusable.yml`, with reasons (backlog task filed):
  - `use_shared_engine`: the engine's CI adapter (`installer-engine-ci*.ts`) is the tracked
    candidate path for SAM's own production CI (`tasks/backlog/2026-11-09-installer-shared-engine-follow-ups.md`).
  - `installation` / secondary-installation plumbing: it is woven into the production
    "Configure Worker Secrets" env lines and `configure-secrets.sh`; unwinding it changes
    production secret wiring. Also shares `workflow-resource-names.mjs` / `resolve-installation-zone.mjs` with `teardown.yml`.
- Audit modes of `deploy-staging.yml`:
  - `performance_audit(_only)`: removed. Same spec runs through the service tool:
    `SAM_PERFORMANCE_AUDIT=true staging-service.mjs smoke <inst> -- admin-runtime-performance.spec.ts`
    (smoke passes its environment to Playwright).
  - `github_trigger_audit(_send_only)`: removed. Staging webhook delivery is now verified with a
    real GitHub-originated event (`scripts/e2e/github-originated-audit.mjs`, 2026-12-08), which
    needs no Actions secret. `github-trigger-staging.mjs --phase=send` stays for the production audit workflow.
  - `agent_email_dns_audit`: removed with `scripts/e2e/agent-email-dns-staging.mjs`, its only
    caller (a one-off provider compatibility check from the agent-email prototype; git history keeps it).
  - `activation_only`: removed; `reliability-storage-activation.yml` already runs the same script for staging.
- `staging-installations.mjs workflow-target` was only used by `deploy-staging.yml`.
- `staging-migration-guard.mjs` is still the library behind `check-staging-do-migrations.mjs`;
  only its workflow CLI goes.
- `deploy-installer.yml` pushes on `sam/**` redeploy the staging installer whose pinned commit a
  new takeover approves.

## Checklist

- [x] Fill both `serviceOrigin` values in `scripts/deploy/staging-services.json`
- [x] Delete `deploy-staging.yml`, `staging-lease.mjs`, `staging-lease-queue.mjs` and their tests
- [x] Remove `workflow-target` mode from `staging-installations.mjs`; remove the workflow CLI of `staging-migration-guard.mjs`
- [x] Remove staging fake AI step and non-production Health Check from `deploy-reusable.yml`
- [x] Delete `scripts/e2e/agent-email-dns-staging.mjs`
- [x] Remove `'sam/**'` push trigger in `deploy-installer.yml` (keep main + dispatch)
- [x] Update quality tests (`deploy-staging-permissions`, `staging-installations`, `github-trigger-audit`, `dependency-governance`, `installer-engine-workflow`, `fake-ai-upstream`, `verify-deployment`, staging-service tests)
- [x] Rewrite rule 13 + full reference, `/do` Phase 6 (both copies), CLAUDE.md, rules 27/32, 02 full, constitution, public docs
- [x] DO-migration flow on staging2: use staging2 for such a branch only if it will merge (redeploying `origin/main` is refused by the migration preflight and tags cannot roll back); otherwise ask a person to reset; backlog task for person-only reset
- [x] Backlog task for remaining staging-only plumbing in `deploy-reusable.yml`
- [x] `pnpm quality:agent-context-budget --check`
- [x] Staging: `status` both, reserve/deploy --wait/smoke/release on one installation with checked-in origins

## Acceptance criteria

- No workflow, script, rule or doc tells an agent to deploy staging through GitHub Actions.
- `staging-service.mjs status <inst>` works with no `STAGING_SERVICE_ORIGIN`.
- Production deploy path behaviour unchanged.
- A branch push no longer redeploys the staging installer.
