# Runtime-tunables check gives a different answer when packages are built

## Problem

`pnpm quality:runtime-tunables` (`scripts/quality/check-runtime-tunables.ts`) reads the API
`Env` interface through ts-morph. Part of that interface comes from worker module packages
through their built `dist/` types. With `packages/repo-hosting` built, the check reports eight
names declared in `packages/repo-hosting/src/repo-browse/artifacts-budget.ts`
(`ARTIFACTS_BROWSE_MAX_CONCURRENT`, `..._MAX_DIFF_BYTES`, `..._MAX_DIFF_EDITS`,
`..._MAX_EXPANDED_BYTES`, `..._MAX_OBJECT_BYTES`, `..._MAX_OBJECTS`, `..._MAX_TRANSFER_BYTES`,
`..._TIMEOUT_MS`) as new tunables. Without a build, they are invisible and the check passes.
So the answer depends on whether the workspace happens to be built.

## Context

Found 2026-12-27 while validating PR #3313, which does not touch these names. A fresh
checkout of `origin/main` without built packages passed; the built working tree failed.

## Acceptance Criteria

- [ ] The check returns the same result whether or not worker module packages are built
      (resolve package `Env` members from source, or build them first in the check)
- [ ] The eight `ARTIFACTS_BROWSE_*` names are moved to the admin settings registry or given
      a documented bootstrap-only reason in `runtime-tunables-baseline.json`
- [ ] A test covers an `Env` member that arrives through a worker module package
