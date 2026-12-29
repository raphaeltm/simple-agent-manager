# `quality:runtime-tunables` gives a different result when packages are built

## Problem

`pnpm quality:runtime-tunables` (`scripts/quality/check-runtime-tunables.ts`) lists the scalar
properties of the API `Env` interface with ts-morph. `Env` extends types from the worker module
packages (`RepoHostingEnv` and others), which resolve through each package's built `dist/`.

- In CI the Code Quality Checks job runs the check without building the packages, and it passes.
- In a workspace where the packages are built, the check fails on eight names that are in
  neither the admin settings registry nor the baseline:
  `ARTIFACTS_BROWSE_MAX_CONCURRENT`, `ARTIFACTS_BROWSE_MAX_DIFF_BYTES`,
  `ARTIFACTS_BROWSE_MAX_DIFF_EDITS`, `ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES`,
  `ARTIFACTS_BROWSE_MAX_OBJECT_BYTES`, `ARTIFACTS_BROWSE_MAX_OBJECTS`,
  `ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES`, `ARTIFACTS_BROWSE_TIMEOUT_MS`
  (`packages/repo-hosting/src/repo-browse/artifacts-budget.ts`).

So the check does not see tunables that a package adds to `Env`, which is the case it exists to
catch, and its result depends on local build state. That the CI run does not resolve the
inherited types is an inference from the two results; confirm it first.

## Context

Found on 2026-12-28 while running the check for
`tasks/archive/2026-12-28-sleep-save-size-admin-setting.md`. `main` CI was green on the same
commit (`82aae5873`).

## Acceptance criteria

- [ ] The check reads inherited `Env` properties the same way with and without built packages
      (for example, from package sources), and CI and a built workspace agree.
- [ ] The eight `ARTIFACTS_BROWSE_*` names are moved to admin settings or recorded in the baseline
      with a reason.
- [ ] A test covers a tunable that reaches `Env` through a package type.
