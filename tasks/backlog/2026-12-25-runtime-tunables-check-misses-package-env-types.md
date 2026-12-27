# Runtime tunables check gives a different answer depending on whether packages are built

## Problem

`pnpm quality:runtime-tunables` passes in CI and fails locally after a build, on the same commit.

The Worker's `Env` inherits scalar fields from `RepoHostingEnv` (`packages/repo-hosting/src/env.ts`), which extends `ArtifactsBrowseSettings`. The check (`scripts/quality/check-runtime-tunables.ts`) reads `Env` through the package's built types. The `Code Quality Checks` CI job does not build packages, so those fields are probably unresolved there and never counted. With `dist/` present, the check reports eight `ARTIFACTS_BROWSE_*` names that are neither in the baseline nor in the admin settings registry.

So CI does not ratchet tunables that worker packages add to `Env`.

## Context

Found on 2026-12-25 while validating `sam/keep-sleeping-chats-saved-jbdkgd`, which does not touch these names. The local failure was observed; the CI explanation comes from reading the workflow and has not been confirmed by a CI run.

## Acceptance Criteria

- [ ] The check gives the same result with and without built packages
- [ ] Fields a worker package adds to `Env` are ratcheted, with a test
- [ ] The eight `ARTIFACTS_BROWSE_*` names are moved to the admin settings registry or recorded with a reason
