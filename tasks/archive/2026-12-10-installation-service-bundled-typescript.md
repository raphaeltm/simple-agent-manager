# Installation service as a bundled, typechecked TypeScript Worker

Parent task 01M9EDM2BDMJGBGPHPS9NXJTKK (piece 0 of the staging-deploys-via-installation-service plan,
idea 01M98WWPM916ASM0TM1J09TFS8). SAM task 01M9FZKWXBDJKGTDG97KBDGA2X.

## Problem

The owner-account installation ("maintenance") service that `apps/installer/src/provision.ts`
uploads (`uploadMaintenance`, `main_module: 'worker.js'`) is assembled from template strings
(`maintenanceSource`, `maintenanceJobsSource`, `sourcePolicyFactory`, `builderSource`). None of
it is typechecked, linted or unit-testable as code. Later pieces roughly triple its size.

## Research findings

- `maintenance.ts` (coordinator, pages, cookies, CSP), `maintenance-jobs.ts` (manifest, builder
  RPC, deployment panel, job actions), `source-policy.ts` (IIFE serialized twice), `builder.ts`
  (InstallationBuilder DO + `supervisor` Node script for the container) are concatenated into
  `worker.js` by `provision.ts`.
- `maintenance-brand.generated.ts` (gitignored, produced by `scripts/build-scene.mjs`) holds the
  shell HTML and CSP script hashes. `build-scene.mjs` extracts `maintenanceClientScript` by regex
  from its source file to hash it, so that file must stay one template literal.
- The supervisor is Node code passed as `node -e` text to the container: it must remain a string.
  `canonicalSourceBootstrap` (scripts/deploy/installer-source-cache.mjs) is already a literal string.
- esbuild 0.28.2 is already in the lockfile (apps/www pins it).
- Tests execute the strings with `new Function(...replace(...))`; `browser-audit.ts` imports the
  module via a data: URL. `builder.test.ts` regex-extracts `BUILDER_SUPERVISOR`.
- Lint bans `JSON.parse(...) as T`, `any`, non-null assertions; type-boundary ratchet counts
  `as any`/typed JSON.parse assertions.
- deploy-installer.yml runs typecheck/lint/test, browser audit, staging smoke (real provision +
  health + 401 + claim + delete), then deploy.

## Checklist

- [x] Add esbuild devDependency to apps/installer
- [x] `src/service/` TS modules: index, html/page helpers, coordinator, jobs, panel, source policy,
      builder DO, builder validators, supervisor string, client script
- [x] `scripts/build-service.mjs` bundles `src/service/index.ts` into the gitignored
      `src/maintenance-service.generated.ts`, run from build-scene after the brand module
- [x] `provision.ts` uploads the bundle; delete the old string modules
- [x] Port tests to import the TS modules directly
- [x] Bundle test: exports, DO classes, default fetch, determinism, client script/CSP hash
- [x] Browser audit imports the bundle
- [x] Local differential check old strings vs new bundle (responses byte-identical)
- [x] Docs: README/AGENTS mention of the service layout
- [x] typecheck, lint, test, build; file sizes < 500 lines
- [x] Staging: deploy-installer.yml on branch (smoke provisions from the bundle), run 48554525332
- [ ] Re-pin staging installer to main after merge

## Acceptance criteria

- Uploaded Worker exports `default`, `MaintenanceCoordinator`, `InstallationBuilder`; same
  metadata, bindings, migrations, routes, HTML, CSP hashes, cookies and responses.
- Bundle is deterministic (same source → same bytes), test-enforced.
- Builder container side unchanged (supervisor text identical).
- Installer typecheck/lint/test/build green; staging smoke passes on the branch.

## Implementation notes

- Differential check (local, `.tmp/svc/diff.mjs`, not committed because the old string modules are
  deleted): six scenarios (bootstrap, required recovery + rotation, full install lifecycle incl.
  cancel/resume/timeout/interrupt/setup, update preview + approved update, adopted takeover,
  direct builder RPC incl. invalid inputs and sanitizers) run through the old `worker.js` and the
  new bundle with a fixed clock and seeded randomness. Every response status, header and body,
  every storage write, alarm, container start (env + entrypoint) and R2 write is byte-identical.
  A one-word mutation of the bundle is detected.
- Builder supervisor stays a string (`node -e` in the container); it is identical text.
- Review follow-up: the coordinator, jobs, builder and worker suites now also run against the
  exact bundled module (Vitest project `service-bundle`, `tests/service-under-test.ts`); a
  corruption of only the generated bundle is caught there and not by the source project.
- Staging: push run 48554328423 failed once at "Authenticated bootstrap landing failed" after
  health, 401 and claim had passed; the same bundle passes the full claim + landing flow in local
  workerd (`wrangler dev`), and the `mode=preserve` dispatch run 48554525332 passed every step.
