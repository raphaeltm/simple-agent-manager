# The runtime settings check does not see settings that packages add

## Problem

`pnpm quality:runtime-tunables` (`scripts/quality/check-runtime-tunables.ts`) lists the scalar
fields of `Env` in `apps/api/src/env.ts`. That interface extends types from the worker packages, which
resolve through their built `dist/`. CI runs the check without building them, so their fields are
missing from the list and a new one passes unnoticed. With the packages built, the check fails on
`main` for the eight `ARTIFACTS_BROWSE_*` names of
`packages/repo-hosting/src/repo-browse/artifacts-budget.ts`.

## Context

Found on 2026-12-28 while running the check locally for the tool updates of own machines
(`tasks/archive/2026-12-28-own-machine-tool-updates.md`). Not caused by it.

## Acceptance criteria

- [ ] The check gives the same answer whether or not the packages are built
- [ ] It fails when a type it needs cannot be resolved, instead of skipping its fields
- [ ] The eight existing names are in the admin settings registry, or in the baseline with a reason
