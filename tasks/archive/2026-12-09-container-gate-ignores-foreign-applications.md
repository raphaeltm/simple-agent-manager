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
- [x] Staging deploy from this branch passes the snapshot step while the builder exists

## Acceptance Criteria

- [x] A foreign application with no version does not fail the gate (unit, real parser)
- [x] A named application with no version still fails (unit)
- [ ] `Deploy Staging` from this branch gets past `wait-container-rollout.ts snapshot` and
      finishes, with the installation service's builder application still in the account

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3098 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 1 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3098's description and comments, not re-run here.

The snapshot-step item is ticked from #3098's read-only `wait-container-rollout.ts snapshot` run against the staging account with the builder application present. The `Deploy Staging` criterion is obsolete: #3126 (2026-12-14) retired the GitHub Actions staging deploy, and every production deploy since #3098 merged has passed the same rollout gate.
