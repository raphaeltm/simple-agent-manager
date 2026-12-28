# Installer staging smoke: test under bootstrap consent scopes

## Problem

1. **The staging smoke cannot see a consent-scope failure.** `apps/installer/scripts/staging-smoke.ts`
   calls `provision()` with the deployment API token (`CF_API_TOKEN`), which can create Workers and
   Containers. Real users provision with an OAuth token limited to the bootstrap scopes. Until
   `0f72992c2` those were `account-settings.read workers-scripts.edit`, and `workers-scripts.edit`
   is the Workers Editor role, which cannot create Workers. Every real bootstrap install got HTTP
   403 on `PUT /accounts/:account/workers/scripts/:name`, while the smoke stayed green. (The upload
   also declared a builder container, which needs `containers.write`; `dbede9c7d` removed that for
   bootstrap.)
2. **The smoke's owner-handoff check is flaky.** Deploy run 42205126502 failed twice in a row on a
   commit that did not touch the maintenance Worker, then passed on the third attempt:
   - attempt 1: `Owner handoff failed` (claim POST returned non-200; the status is not logged)
   - attempt 2: `Unauthenticated bootstrap expected401; health=500, anonymous=500`
     The same script passed locally at 11:01 UTC against staging with the same code.

## Context

Found 2026-11-06 while debugging the first real OAuth install attempt on staging
(`install.sammy.party`, PR #2475). The 403 was confirmed by the `installer.step_failed` log line
added in `a7586a0a0`.

## Acceptance Criteria

- [ ] The smoke provisions with a credential limited to the bootstrap permissions (for example, a
      temporary account API token with only Workers Scripts Write and Account Settings Read,
      created and deleted by the smoke), so a container declaration or any new permission need
      fails the deploy. This needs a CI credential allowed to create account API tokens; the
      managed staging `CF_TOKEN` returns 9109 on `/tokens`.
- [ ] A 500 on the claim or landing that comes from an edge or Durable Object that is not ready yet is
      retried within the time limit, without hiding a real service failure; or failing at once is
      confirmed as the intended behavior, with the reason recorded.

## Reconciliation (2026-12-14)

Narrowed to the consent-scope criterion. The flake criteria (log the claim and health status, retry
only on propagation responses, explain `health=500` on a fresh upload) moved to
`2026-12-10-installer-staging-smoke-propagation-flakes.md`, which tracks the same edge-propagation
class with newer evidence. The readiness loop in `apps/installer/scripts/staging-smoke.ts` now logs
the status and `cf-ray` and retries only 401/404/503. The claim and landing steps still do not.

## Reconciliation (2026-12-28)

The propagation-flakes file was merged back into this one. #3176 made the claim and landing steps
retry 404 and 503 inside a time limit and log the status and `cf-ray`. The `health=500` seen in
run 42205126502 is explained by a later run with the same symptom (46657022290, recorded in
`apps/installer/scripts/staging-smoke.ts:69-73`): a new Worker answers through its Durable Object,
which can return 500 for the first seconds after an upload. The readiness loop now waits that out and
still fails on a 500 that lasts. Still open: a 500 on the claim or landing
fails at once (`settled`, same file, lines 164-182), while the merged file asked for retries on
Cloudflare's own 5xx responses there too. See the second criterion above.
