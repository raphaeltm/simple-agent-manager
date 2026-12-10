# Installation service updates its own Worker after a successful deploy

Task 01M9G8FC4WE2MJ22TYJNSAD6ZT (parent 01M9EDM2BDMJGBGPHPS9NXJTKK). Piece 1 of plan idea
01M98WWPM916ASM0TM1J09TFS8 (design: Library /engineering/deployments/design-staging-deploys-via-installation-service.md).

## Problem

`provision.ts` uploads the installation ("maintenance") service Worker once and never replaces
it, so a live service can never receive new features. Piece 2 also needs the deployment token to
hold Cloudflare Artifacts edit access.

## Research findings

- The service bundle (`scripts/build-service.mjs`) is gitignored and needs `build-scene.mjs`
  (Astro build) first; ~855 KB with inlined fonts. A deployed commit's bundle must therefore be
  built from the checked-out source in the builder container.
- The builder container's supervisor (`builder-supervisor.ts`) reports through a 64 KB `/status`;
  the builder DO stops (destroys) the container on `completed`, so the bundle must be fetched before
  stop and stored in the private `BUILDER_ARTIFACTS` R2 bucket.
- The engine `build` phase is checkpointed: on resume it is skipped, so relying on its incidental
  `turbo build` of the installer is unsafe. The supervisor runs a dedicated bundle step instead.
- The coordinator has no alarm; it learns of completion through `maintenanceReconcile` (page view or
  job action). Self-update runs there, once per job.
- A Worker upload restarts Durable Objects, so the coordinator records `uploading` before the PUT and
  confirms on restart by comparing its own bundle version.
- "Artifacts Edit" is the dashboard label of the catalog group `Artifacts Write`
  (tests/fixtures-permission-groups.json, captured from the API). The deployment plan already requests
  `Artifacts Read` + `Artifacts Write` optionally since #2610: skipped when absent/ambiguous, and the
  token is recreated without them when Cloudflare refuses.
- `maintenanceDeploymentPanel` and `MaintenanceCoordinator.handle` are Sonar cognitive-complexity hot spots.

## Checklist

- [x] Self-hashing bundle version (`service/version.ts`, build-service.mjs stamps it); `/health` reports it
- [x] `scripts/service-artifact.mjs` builds the deployed commit's bundle + sidecar
- [x] Supervisor builds the bundle after a successful engine run (no secrets in its env), serves it on `/service-bundle`
- [x] Builder captures, verifies and stores the bundle in R2 before stopping a completed job
- [x] Coordinator self-update module: once per successful approved job, verify, upload with keep_bindings, record result
- [x] Shared script-upload constants used by provision.ts and self-update
- [x] Panel shows self-update failure visibly; split panel/coordinator complex functions
- [x] Artifacts Write (= dashboard "Artifacts Edit") documented; explicit test
- [x] Rollback documentation
- [x] Tests: success path one upload w/ bindings; upload error non-fatal + reported; failed deploy no update; /health version; token plan
- [x] typecheck lint test build
- [x] staging installer deploy (preserve) from branch: run 48596695987 green, real self-update upload observed
- [x] re-pin staging installer to main after merge: run 48600130830 (main f90ffc44, mode preserve) green

## Acceptance criteria

- A completed approved deploy/update/takeover job leads to exactly one PUT of the deployed commit's bundle,
  with keep_bindings for vars and secrets, the same DO/R2 bindings and no migrations.
- A failed upload leaves the job completed and shows a visible notice on the service page.
- A failed/cancelled job never uploads.
- `/health` includes `version`, the running bundle's content hash.

## Review notes

- security-auditor: no CRITICAL/HIGH. Fixed: capped bundle read + Content-Length, process-group kill,
  300 s default, self-update can never throw out of reconcile, stored bundle deleted after a final outcome,
  security.md states the trust model (same source and build as the deployed SAM, persistent).
  Not changed: concurrent reconciles are already serialised by the coordinator's request queue;
  sources only move forward (verifySource), so no downgrade path.
- cloudflare-specialist: no blocker. Fixed: a network error after sending stays `uploading`
  (confirm or bounded retry), Cloudflare error codes shown. Open uncertainty (documented in PR): whether
  dashboard-set observability/tail settings survive a script PUT; provision sets none.
- task-completion-validator: WARN only for staging pending and unticked checklist.

## Staging findings

- Real Cloudflare showed the uploaded version live at 100% while the coordinator Durable Object kept
  the old code for minutes: the default DO code-update strategy is deferred (until idle, up to 5 min).
  Fixed by `code_update_strategy: { mode: 'immediate' }` in `serviceUpdateMetadata`; verified in run
  48596695987 (switch observed after 10 s, claim proved kept vars and secret).
- Merged as PR #3104 (f90ffc44). The production installer deploy's readiness check timed out on edge
  propagation (same signature as the 14:27 main run) while `install.simple-agent-manager.org/health`
  already served f90ffc44 with OAuth configured; re-run once.
