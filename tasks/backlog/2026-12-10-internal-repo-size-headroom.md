# Internal repo size headroom (1 GB Artifacts limit)

## Problem

Each installation service fills its internal Artifacts repo with SAM's full `main` history
(created empty by `createInternalRepo` in `apps/installer/src/service/internal-repo.ts`, filled in
pushes by `sync-supervisor.ts`; Cloudflare's import refuses anything over 40 MB), because builds
refuse a shallow clone (`resolve-vm-agent-release.sh`, the engine preflight and
`installer-source-cache.mjs`). On 2026-12-10 `main` packed to about 497 MB (5,530 commits,
116k objects). Repos created on or after 2026-09-29 are capped at 1 GB, so growth at the
current rate reaches the cap in roughly a year, and Artifacts' own storage accounting was not
measured on Artifacts. On 2026-12-13 a full fill on Artifacts (deploy-installer run 49150209420) gave a clone that packs to 560 MiB (a local fill stored 496.6 MiB): about 55% of the cap.

## Context

Found while building piece 2 of the staging-deploys-via-installation-service design
(task 01M9GH4AA9WC9FAMB5YHTE20QC). Depth 2000 is still 476 MB: the current tree dominates, so a
depth limit buys little and breaks builds.

## Acceptance Criteria

- [ ] Measure a real full fill's stored size on Artifacts (deploy-installer.yml `artifacts_full_fill` reports the packed size of a full clone).
- [ ] Record the size on the service page or in the sync result so growth is visible.
- [ ] Decide the remedy before 800 MB: VM-agent release resolution that tolerates a bounded
      shallow history (a non-boundary `rev-list` result is exact), or a request to raise the cap.
