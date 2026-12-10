# Container rollout gate fails on another owner's container application

## Problem

Since 2026-12-09 21:32Z every GitHub Actions deploy to the staging Cloudflare account fails in
the pre-deploy step `wait-container-rollout.ts snapshot` with `Unreadable container API version`
(runs 48411965250 and 48413017611 on another branch; last good staging deploy 20:29Z).

## Research

- At 21:32Z the installer takeover rehearsal created an installation service in that account.
  `provision()` (`apps/installer/src/provision.ts`) creates its builder with a direct
  `POST /containers/applications` (`scheduling_policy: durable_object`). Read back from the
  Containers API at 21:56Z, that record has `"version": null` and no rollouts. The other six
  applications have integer versions.
- `applications()` in `scripts/deploy/container-rollout.ts` validated the `id`, `name` and
  `version` of every application in the account, and only afterwards did callers select by name
  (`snapshotApplications`, the poll in `waitForContainerRollouts`, `latestRolloutFailed` in
  `scripts/deploy/container-image-reuse.ts`). One record the deployment does not own therefore
  failed all three.
- The installer's own build does not run this gate (only `deploy-reusable.yml` does), so the
  takeover itself is unaffected.
- The same would happen on production between creating its installation service and the end of
  GitHub Actions deploys, and permanently on any account that holds both an Actions-deployed SAM
  and an installation service.

## Implementation Checklist

- [x] `RolloutApi.applications(names)` validates and returns only the named applications; every
      record must still have a readable name, and a named record still fails closed
- [x] All three callers pass the names they need
- [x] Regression tests through `createRolloutApi` with a record shaped like the builder's:
      ignored when not asked for, rejected when asked for, unreadable name rejected, snapshot of
      own applications taken beside it
- [x] Removing the fix reddens the two new behaviour tests (verified)
- [ ] Staging deploy from this branch passes the snapshot step while the builder exists

## Acceptance Criteria

- [x] A foreign application with no version does not fail the gate (unit, real parser)
- [x] A named application with no version still fails (unit)
- [ ] `Deploy Staging` from this branch gets past `wait-container-rollout.ts snapshot` and
      finishes, with the installation service's builder application still in the account
