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

- [x] Measure a real full fill's stored size on Artifacts (deploy-installer.yml `artifacts_full_fill` reports the packed size of a full clone).
- [ ] Record the size on the service page or in the sync result so growth is visible.
- [x] Decide the remedy before 800 MB: VM-agent release resolution that tolerates a bounded
      shallow history (a non-boundary `rev-list` result is exact), or a request to raise the cap.
      (Decided and applied: the fresh git history of 2026-12-19, see the 2026-12-21 reconciliation.)
- [ ] Confirm the remedy: re-run `deploy-installer.yml` `artifacts_full_fill` on the new history and
      record the packed size. That job fills a throwaway repository, so it measures what a fresh
      fill of `main` costs, not the storage an existing installation repository already holds.

## Reconciliation (2026-12-14)

Still open, narrowed.

- The measurement is done: a full fill packed to 560 MiB on 2026-12-13 (deploy-installer run 49150209420, above).
- #3122 shrank the tracked tree: a fresh one-commit repo of the tip packs to 58.4 MiB, down from 333.3 MiB. The existing history still carries the old blobs.
- #3121 made the VM-agent release identity a content hash that depth-1 and `blob:none` clones resolve correctly. That is the "tolerates a shallow history" remedy for the release step only. `installer-source-cache.mjs` still refuses shallow clones on purpose.
- The planned fresh git history (idea 01M9R56G5VCK40K2P9037Y13NC) is the likely remedy for the cap. Re-measure after it lands.

Still open: making the size visible (criterion 2), and confirming the remedy once the history restart lands.

## Reconciliation (2026-12-21)

Still open: criteria 2 and 4. Lower priority now.

- The remedy landed. `main` restarted on a fresh history on 2026-12-19 (root `1e9c7ba71`).
  A `--single-branch` bare clone of `main` taken 2026-12-21 packs to 61.9 MiB (12,876 objects),
  down from about 497 MB. That is the size of that clone, not a measurement of an installation's
  Artifacts repository.
- Not yet confirmed: a full fill on the new history (criterion 4, added after CodeRabbit's review of
  #3182).
- Still open: criterion 2, recording the size on the service page or in the sync result so growth
  stays visible.
