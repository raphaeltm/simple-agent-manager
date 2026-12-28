# Runtime-tunables ratchet cannot see Env fields inherited from built packages

## Problem

`pnpm quality:runtime-tunables` (`scripts/quality/check-runtime-tunables.ts`) lists the scalar
properties of the API `Env` interface with ts-morph. `Env` inherits fields from worker module
packages through their built `dist/` type declarations. CI's "Code Quality Checks" job runs the
ratchet right after `pnpm install`, before any package is built, so inherited fields are invisible
and the check passes. With packages built (any local run after
`turbo run build --filter=@simple-agent-manager/api^...`) it fails on current `main`:

```text
ARTIFACTS_BROWSE_MAX_CONCURRENT, ARTIFACTS_BROWSE_MAX_DIFF_BYTES, ARTIFACTS_BROWSE_MAX_DIFF_EDITS,
ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES, ARTIFACTS_BROWSE_MAX_OBJECT_BYTES, ARTIFACTS_BROWSE_MAX_OBJECTS,
ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES, ARTIFACTS_BROWSE_TIMEOUT_MS: add runtime controls to the admin
settings registry; bootstrap-only exceptions need a documented reason in runtime-tunables-baseline.json.
```

These were added by #3134 (`packages/repo-hosting/src/repo-browse/artifacts-budget.ts`) and reach
`Env` through `RepoHostingEnv` (`packages/repo-hosting/src/env.ts`). Verified 2026-12-16: moving
`packages/repo-hosting/dist` aside makes the same check pass.

## Context

Found while validating the Library folder-limit PR (branch `sam/library-unlimited-folders`). Not
caused by that PR.

Seen again on 2026-12-25, 2026-12-27 (PR #3313) and 2026-12-28 (PR #3324), each time by an agent
whose change did not touch these names. Three more backlog files for it were merged into this one
on 2026-12-28. SAM idea `01MAJXA2R66KT5HDC3VQRZEYEK` tracks the same gap.

## Acceptance Criteria

- [ ] The ratchet sees every scalar `Env` field, including those inherited from package types,
      and gives the same answer whether or not packages are built (resolve package sources, or
      build first in CI)
- [ ] It fails when a type it needs cannot be resolved, instead of skipping that type's fields
- [ ] The eight `ARTIFACTS_BROWSE_*` tunables either move to the admin settings registry or get a
      documented bootstrap exception in `scripts/quality/runtime-tunables-baseline.json`
- [ ] A test proves a package-inherited tunable is reported (red without the fix)
