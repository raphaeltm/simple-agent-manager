# deploy-reusable.yml: remove secondary-installation plumbing and decide the shared-engine opt-in

## Problem

Since 2026-12-14 the only caller of `.github/workflows/deploy-reusable.yml` is `deploy.yml`
(production, and self-host forks, always `environment: production`). The staging caller
(`deploy-staging.yml`) was retired. Two inputs now have no caller:

- `installation` and everything keyed on `steps.deploy_resources.outputs.secondary`: the "Resolve
  Installation Zone" and "Bootstrap Secondary Installation" steps, the `secondary != 'true' &&
secrets.X || ''` guards on the "Configure Worker Secrets" env, `SECONDARY_AGENT_SIGN_IN_TRUST`,
  `AGENT_SIGN_IN_TRUST_KEEP_WHEN_UNSET`, `WORKERS_DEV_SUBDOMAIN`, and the matching branches of
  `scripts/deploy/configure-secrets.sh` and `scripts/deploy/bootstrap-staging-installation.ts`.
- `use_shared_engine`, with `scripts/deploy/installer-engine-ci*.ts` behind it.

They were left in place in the cutover PR on purpose: removing them rewrites production secret
wiring, which that PR was required to leave untouched. They are inert in production
(`secondary` is always false there, `use_shared_engine` always unset).

## Acceptance Criteria

- [ ] Decide `use_shared_engine` together with
      `tasks/backlog/2026-11-09-installer-shared-engine-follow-ups.md` ("Decide whether SAM's own
      CI should switch to the shared engine"). Staging now runs the engine on every deploy
      through its installation service, which is the staging qualification that item asked for.
      If production will not use it from Actions, remove the input, the steps and the CI adapter.
- [ ] Remove the secondary-installation plumbing from `deploy-reusable.yml` and
      `configure-secrets.sh`, keeping `workflow-resource-names.mjs` / `resolve-installation-zone.mjs`
      where `teardown.yml` and the installer still use them.
- [ ] A names-only comparison of the Worker secret mappings the "Configure Worker Secrets" step
      and `configure-secrets.sh` would write for production (a test over the parsed workflow and
      script, or a planning mode that prints names only, never values) is identical before and
      after. A `dry_run` deploy does not prove this: it skips that step.
