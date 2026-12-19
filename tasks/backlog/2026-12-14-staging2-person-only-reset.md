# Person-only reset of staging2 from its installation service page

## Problem

Durable Object migrations only move forward. When a branch that adds a migration tag deploys to
`staging2` and then does not merge, every main-based deploy to staging2 fails the migration
preflight (`scripts/deploy/durable-object-migrations.ts` refuses a deployed tag missing from the
checked-in history). Redeploying `origin/main` cannot fix it. The old Actions path told agents to
tear staging2 down and redeploy main; since 2026-12-14 staging deploys go through each
installation's service, agents cannot tear down through it, and in staging mode it accepts any
commit.

Today the only recovery is a person running the Actions Teardown workflow for `staging2` and then
redeploying and redoing staging2's manual setup (credentials, pool machines, sign-in trust).

## Proposed

A reset action on the installation service page, available only to the owner (never through the
agent API), that tears the installation's resources down and redeploys `main`, with the same
safety checks as `.github/workflows/teardown.yml` (only `sam2-*` resources, the `staging2` stack,
the `sammy2.party` zone's workspace and node records). It must say plainly that the manual setup
must be redone afterwards, or preserve it.

## Context

- Task `tasks/archive/2026-12-14-staging-deploys-via-installation-services.md`; rule 13 full
  reference, "Branches that add a Durable Object migration".
- Raphaël was asked about the replacement flow by parent task 01M9EDM2BDMJGBGPHPS9NXJTKK.

## Acceptance Criteria

- [ ] The owner can reset staging2 from the service page; agents cannot (agent API test).
- [ ] After a reset, a main-based deploy to staging2 succeeds (live evidence).
- [ ] Rule 13 and `/do` Phase 6 point at the reset instead of "file an inbox item".
