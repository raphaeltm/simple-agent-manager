# Internal repo size headroom (1 GB Artifacts limit)

## Problem

Each installation service imports SAM's full `main` history into its internal Artifacts repo
(`apps/installer/src/service/internal-repo.ts`, `importInternalRepo`), because builds refuse a
shallow clone (`resolve-vm-agent-release.sh`, the engine preflight and
`installer-source-cache.mjs`). On 2026-12-10 `main` packed to about 497 MB (5,530 commits,
116k objects). Repos created on or after 2026-09-29 are capped at 1 GB, so growth at the
current rate reaches the cap in roughly a year, and Artifacts' own storage accounting was not
measured (the staging token could not import).

## Context

Found while building piece 2 of the staging-deploys-via-installation-service design
(task 01M9GH4AA9WC9FAMB5YHTE20QC). Depth 2000 is still 476 MB: the current tree dominates, so a
depth limit buys little and breaks builds.

## Acceptance Criteria

- [ ] Measure a real full import's stored size on an account whose token can import.
- [ ] Record the size on the service page or in the sync result so growth is visible.
- [ ] Decide the remedy before 800 MB: VM-agent release resolution that tolerates a bounded
      shallow history (a non-boundary `rev-list` result is exact), or a request to raise the cap.
