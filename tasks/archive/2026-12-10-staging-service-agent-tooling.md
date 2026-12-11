# Agent-side tooling for staging deploys through an installation service (piece 5a)

SAM task 01M9H4YN2GTZ4CQEGWVXXTCPZW. Plan: idea 01M98WWPM916ASM0TM1J09TFS8. Design: Library
`/engineering/deployments/design-staging-deploys-via-installation-service.md`.

## Problem

Staging deploys are moving off GitHub Actions (`deploy-staging.yml` + `staging-lease.mjs`) onto
each staging installation's installation service (agent API shipped in #3108, queue and staging
mode in #3109). Agents need one helper for the flow (status, reserve, push + deploy, follow the
job, release) plus the two checks the service deliberately does not run: the Durable Object
migration guard for primary staging and the smoke suite. Docs/rules/workflows switch in 5b.

## Research findings

- Agent API: `apps/installer/src/service/agent-api.ts`, `agent-queue-routes.ts`, `agent-deploy.ts`.
  Queue view: `agent-queue.ts` `queueView` (`holder`, `queue[]`, `you.{holds,mayDeploy,position,turnStarts,turnEnds}`).
  Job statuses: `starting`/`running` active, `queued` before the builder accepts; anything else terminal; `completed` = success.
- Tokens: workload-identity token audience = service origin; ~5 min life. One `exec_with_secrets`
  call injects one `SAM_OIDC_TOKEN`, so `--wait` must stop before the token expires and hand back a
  resume command (`job <installation> <jobId> --wait`).
- Push token reaches git through `GIT_CONFIG_COUNT/KEY/VALUE` (installer.mdx example).
- DO migration guard: `scripts/deploy/staging-migration-guard.mjs` (`checkInstallation`,
  `migrationTags`, `newMigrationTags`): compares the branch's `apps/api/wrangler.toml` tags with
  origin/main's. Reuse those exports; read the toml at the given commit with `git show`.
- Smoke suite: `tests/smoke/playwright.config.ts`, env `SMOKE_TEST_URL`, `SMOKE_TEST_API_URL`,
  `SMOKE_TEST_TOKEN`, optional `DEPLOY_CHECK_HEADER_VALUE`. `@playwright/test` is not resolvable
  from the repo root (CI symlinks it); a runner must link the workspace's copy.
- staging2 base domain lives in `scripts/deploy/staging-installations.mjs`; primary staging's
  comes from GitHub vars. The new config map carries both; a test pins staging2 against the allowlist.
- Workflows can't be touched, so CI coverage goes through `pnpm quality:scripts:test` (vitest
  wrapper that runs the node:test files, like `deploy-staging-permissions.test.ts`).

## Checklist

- [x] `scripts/deploy/staging-services.json`: installation -> service origin, base domain (origins null until Raphaël sets them up)
- [x] `scripts/deploy/staging-service-lib.mjs` (+ `staging-service-commands.mjs`, `staging-service-smoke.mjs`): config, args, token checks (audience/expiry, never printed), API client, queue/turn handling, job polling, push env
- [x] `scripts/deploy/staging-service.mjs`: `status`, `reserve`, `deploy`, `job`, `release`, `smoke`
- [x] `scripts/deploy/check-staging-do-migrations.mjs`: commit + installation, reuse guard logic; `deploy` calls it for `staging`, `--allow-do-migration` overrides
- [x] `smoke` subcommand runs `tests/smoke` against a chosen installation with the existing smoke token
- [x] Tests: args, queue/turn + error codes against a mocked service, token never logged, DO check with/without a new migration (real git repo)
- [x] CI wiring through `scripts/quality` vitest
- [x] Live check of status/reserve/release against a throwaway service (agent-api-smoke style) if cheap
- [x] PR description carries the 5b agent-instructions draft; no rule/skill/CLAUDE.md/docs/workflow edits

## Acceptance criteria

- One command per step; tokens never appear in output (tested).
- `deploy` to `staging` refuses a commit adding a DO migration tag unless `--allow-do-migration`.
- Error codes NOT_YOUR_TURN, JOB_RUNNING, COMMIT_NOT_IN_INTERNAL_REPO, SOURCE_UNSUPPORTED produce actionable messages and distinct exit codes.
- Smoke suite runs with one command against `staging` or `staging2`.

## Notes

- Live check (2026-12-10): status/reserve/release against throwaway service `sam-agent-smoke-ssvc7k2q9` (staging account) with a real workload identity token: all exit 0; deploy/job refused NOT_CONFIGURED (exit 6) before any push; service deleted.
- Live smoke (2026-12-10): `smoke staging` via exec_with_secrets `secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"]`: 12 passed, 1 skipped (opt-in performance audit). First run needed `playwright install-deps chromium`: SAM workspaces lack Chromium's system libraries, so the runner installs them when a launch probe fails.
- `SAM_PLAYWRIGHT_PRIMARY_USER` in the workspace env is a `__SAM_SEC…` placeholder; the runner detects it and asks for `secretNames`.
- Review fixes (security-auditor): trace off, push redirects refused, control characters stripped, override announced, redaction before truncation, SAM_OIDC_TOKEN withheld from git and Playwright, baseDomain validated.
- Exit codes are grouped by what the agent should do (4 wait, 6 fix the commit), with the error code named first in the message.
- Open for 5b: replacement for "tear staging2 down and redeploy main" (agents cannot tear down through the service).
