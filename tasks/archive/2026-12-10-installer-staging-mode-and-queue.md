# Installation service: staging mode, deploy queue, fake AI upstream step (piece 4)

## Problem

Piece 4 of the staging-deploys-via-installation-service plan (Library
`/engineering/deployments/design-staging-deploys-via-installation-service.md`, sections 4 and 5;
idea 01M98WWPM916ASM0TM1J09TFS8). Agents can push to `agent/*` in the internal repo (#3108) but
the agent deploy only accepts commits on GitHub main, forward of the deployed one. Staging also
needs the reservation queue that today lives in GitHub Deployments records
(`scripts/deploy/staging-lease.mjs`), and installer-engine builds of staging stacks never deploy
the fake AI upstream Worker that `deploy-reusable.yml` deploys (yet `sync-wrangler-config.ts`
already enables it in the API Worker's vars for those stacks).

Parent task 01M9EDM2BDMJGBGPHPS9NXJTKK. The service stays thin: no smoke tests, DO-migration
guards or audits go into it.

## Research findings

- `apps/installer/src/service/agent-api.ts` (483 lines): deploy refuses `NOT_ON_MAIN`
  (`onUpstreamMain`), `MAIN_REWRITTEN` (`checkInternalMain`), `ALREADY_DEPLOYED`, and
  `SOURCE_NOT_FORWARD` (`checkSource` -> `verifySource` GitHub compare). Adding routes pushes it
  past 500 lines: split deploy and queue into their own modules.
- `source-policy.ts` `verifyAt`: forward check against GitHub compare when a previous commit is
  given; with an internal repo and no previous commit, asks GitHub whether it knows the commit
  (HEAD raw). Both must be skipped in staging mode; the protocol file is still read from the
  internal repo at the commit.
- The builder re-verifies the source at `/start` (`builder.ts`) with `config.previousSourceCommit`,
  so the job config must carry the staging policy (`builder-job-input.ts` `validJob`).
- `refuseRollback` (`scripts/deploy/installer-engine-adoption.ts`) runs only in the takeover
  preflight (`installer-engine.ts`). It also checks the deployment has an owner; only the
  "database newer than source" part is relaxed in staging mode. Engine config reaches the engine
  as `SAM_ENGINE_CONFIG`; the engine at the deployed commit validates it, unknown top-level keys
  are ignored by older engines (fail-safe: they still refuse).
- Owner updates (`/update-preview`, `/update`) stay latest-release, forward-only in both modes.
- `fake-ai-upstream.ts` needs `CREDENTIAL_ENVIRONMENT`, `DEPLOY_STACK`, `RESOURCE_PREFIX`,
  `AI_GATEWAY_ID`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. The engine env already has
  all but the first two. `fakeAiUpstreamPlanOrNull` + `credentialEnvironmentForStack` decide the
  stacks (the same decision `sync-wrangler-config.ts` uses). `deploy-reusable.yml` runs the
  script only when `!inputs.use_shared_engine`, so an engine step does not double-deploy.
- `installer-engine.ts` is 657 lines: keep the addition to one phase call; logic in a new module.
- Queue semantics from `staging-lease-queue.mjs` `resolveTurns`/`decideLease`: one holder; head of
  the queue gets a turn when the slot is free, for grace minutes (default 10); after an early
  release the turn lasts until the holder's announced expiry plus grace; a missed turn drops the
  entry and the next gets its own grace; reservations expire (default 480 min) unless renewed by
  reserving again (place kept); hold = expected deploy (30) + hold (default 30, cap 120).
- Bootstrap services (no `INSTALLATION_CONFIG`) answer every agent call `NOT_CONFIGURED`; queue
  routes need no installation so the live smoke can exercise them on a throwaway service.

## Implementation checklist

- [x] Staging mode setting (`staging-mode.ts`): owner-only `/staging-mode` route, stored in the
      coordinator, bounded change log, banner + section on the page, never written by agent routes
- [x] Agent responses carry `mode` (`staging` | `production`)
- [x] Agent deploy in staging mode: any internal-repo commit (agent/*, backwards, same commit),
      no GitHub main/integrity/forward checks, protocol still checked at the commit
- [x] `verifySource` staging policy (no compare, no GitHub-known HEAD) and job config
      `stagingMode` passed to the builder (validated in `validJob`) and engine
- [x] Engine: `stagingMode` validated; takeover preflight keeps the owner check and skips only the
      "database newer than source" refusal in staging mode; destructive-SQL migration gates unchanged
- [x] Queue (`agent-queue.ts`): reserve/status/release routes, turn/grace/hold/expiry, bounded
      entries, env-configurable timings, deploy refused without the turn (with position),
      a successful deploy makes the caller the holder
- [x] Split agent-api.ts (deploy into its own module) to stay under 500 lines
- [x] Engine phase `fake-ai-upstream` for staging stacks only (new module), panel label
- [x] Tests: mode off/on for agent/* commit, backwards commit, same commit; database ahead refused
      vs allowed with destructive-SQL gate still running; mode not changeable via agent API;
      queue turn order, grace expiry, hold expiry, early release, deploy without turn refused;
      fake AI step runs only for staging stacks
- [x] Live smoke covers queue reserve, status, release
- [x] Docs: installer README / service docs, env reference for new vars

## Acceptance criteria

- [x] With staging mode off, agent deploys behave exactly as before (on main, forward only)
- [x] With staging mode on, a trusted agent deploys an `agent/*` commit and an older commit
- [x] Staging mode cannot be read-changed through `/api/agent/*`
- [x] A deploy by a caller who does not hold the turn is refused with its queue position
- [x] Queue entries and the holder always expire
- [x] Engine builds of staging stacks deploy the fake AI upstream; production stacks never do
- [x] `pnpm --filter @simple-agent-manager/installer typecheck lint test build` pass

## Notes

- Main push of the task file was refused by the repository ruleset; the task file lives on the branch.
- Panel: the fake-AI phase is labelled but not counted as a stage (`panel.ts` conditionalPhases), so
  production installs do not show a step they never run.
- Review follow-ups: per-user queue cap (`AGENT_QUEUE_MAX_ENTRIES_PER_USER`, default 3), owner
  "Clear the deploy queue", confirmation to turn staging mode on with credential warning, queue
  ceiling lowered to 60 entries (value-size bound), labels reject Unicode control/format chars,
  strict parsing of `AGENT_QUEUE_EXPECTED_DEPLOY_MINUTES`.
- First installer staging run failed with a transient 500 on the freshly provisioned throwaway
  service; the re-run of the same commit passed, and the bundle serves 200/401 under local workerd.
