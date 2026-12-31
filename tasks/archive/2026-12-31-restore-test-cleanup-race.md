# Snapshot restore tests race git's background maintenance at cleanup

## Problem

`TestSaveWithoutTheGitHostKeepsPushedCommitsThatAreOnDisk` failed twice on CI, both times after its
assertions had passed: `TempDir RemoveAll cleanup: unlinkat .../restored/.git/objects/pack: directory not empty`
(run 52218220061 on 2026-12-28; run 52936655809, job 163892589271, on 2026-12-31; a rerun passed both times).
Idea `01MAXD4169MS3D4SQS0QE2QSY1`.

## Research

- **Which process writes there.** The restore's own `/usr/bin/git fetch -- <bundle> ...`
  (`session_snapshot_wip_restore.go:59`; both runtimes run `/usr/bin/git` locally) ends with
  `git maintenance run --auto --detach`. That runs `repack -d -l --cruft --write-midx` in
  `restored/.git/objects/pack` and is still writing tens of milliseconds after the fetch returned. Two packs
  (the clone's and the bundle's) are enough to start it.
- **Why only CI.** The CI runner's `/usr/bin/git` is 2.56.1 (job log, image ubuntu-26.04). This
  devcontainer's `/usr/bin/git` is 2.39.5, which runs maintenance in the foreground and finds nothing to do.
  The tests' own `git` (PATH, `/usr/local/bin/git`) is 2.56.1 here too, but the product calls
  `standaloneGitBinaryPath` by absolute path.
- **Evidence.** `GIT_TRACE2_EVENT` of the real test in a container with Git 2.56 mounted as `/usr/bin/git`
  (a local harness outside the repository) shows the detached maintenance, repack, pack-objects
  and multi-pack-index chain in `restored` for both subtests, ending after the fetch returned.
- **Product code is unchanged.** The coordinator chose a test-only fix (option A). The product option (turn
  auto maintenance off in the restore fetches, as `session_snapshot_bundle.go:200` and
  `bootstrap/repository_clone.go:120` already do) is recorded on the idea, not done here.
- **Existing helper.** `withoutGitMaintenance` (`session_snapshot_sleep_loop_test.go`) sets
  `GIT_CONFIG_GLOBAL` with `t.Setenv`, which panics in parallel tests (`session_snapshot_filtered_wake_test.go`
  is parallel) and turns maintenance off for every git in the test, product capture commands included.
  The coordinator asked for repository-local config on the repositories the restore writes into, set in the
  shared helpers, and not a package-wide setting.

## Implementation Checklist

- [x] Enumerate, by trace of the snapshot/restore tests under Git 2.56, every test whose restore starts a
      detached maintenance or repack, and every test that restores into a `t.TempDir()` repository
      (309 tests in 49 files traced; 71 product-started detached maintenances, 6 repacks, all restores)
- [x] One shared test helper that turns auto maintenance off in the repository a restore writes into
      (`withoutAutoMaintenance`, `session_snapshot_test.go`)
- [x] Call it from the shared restore helpers and from every other restore call site in the list
- [x] Decide `withoutGitMaintenance`: removed. With it switched off, its three tests passed twice under
      Git 2.56 and the trace showed no product-started maintenance and no repack (6,907 processes); it also
      hid capture-side maintenance, which the coordinator wants visible
- [x] Proof: trace before (71 product-started maintenances, 6 repacks) and after (0 and 0, 29,729
      processes) for both runtimes; then the whole package with no `-run` selection on the final code
      (31,406 processes: 0 repacks, 0 `unlinkat`, no product-started maintenance in a restore test)
- [x] Try to force the cleanup failure itself; not reproduced (see PR)
- [x] `go test ./internal/server/`, `go vet`, `pnpm quality:go-optional-fields`

## Acceptance Criteria

- [x] Under Git 2.56 as `/usr/bin/git`, no restore in the package's snapshot tests starts detached
      maintenance in a test repository (trace, both runtimes)
- [x] No change outside `_test.go` files and this task file; no retry, sleep, skip or ignored cleanup error
- [x] The PR lists every test that restores into a `t.TempDir()` repository and how it is covered

## Notes

- Test-side git (fixture clones, commits, pushes into `remote.git`, one fetch in the `restarted-default*`
  basis cases) still starts detached maintenance in fixture repositories. It starts early in each test, long
  before cleanup, and none of it repacked in any trace; not changed (go-specialist MEDIUM, answered in the PR).
- `TestStartupFinalCaptureDrainsAndFencesRealMutationSurfaces` (`startup_preservation_test.go`) restores
  through `restoreStartupSnapshotServer`, so the helper covers it; it was outside the first traced selection
  and is in the whole-package trace.
- The 61 detached maintenance runs the product still starts in the whole-package trace come from file-read
  and confined-Git tests (`TestConfinedGit*`, `TestFile*`, `TestGitDiff*`, ...). None restores a snapshot
  and none repacked; out of scope.
- `eviction_snapshot_helper_integration_test.go` (integration tag, real Docker) restores inside a container,
  not into a `t.TempDir()` repository; not changed.
- Local full-package run: all pass except `TestSnapshotCaptureSkipsRegenerableHomeCaches`, which fails the
  same way on unchanged main in this devcontainer (HOME capture, unrelated to Git maintenance).
