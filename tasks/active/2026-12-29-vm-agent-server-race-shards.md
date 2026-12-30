# Keep the internal/server race run inside go test's timeout

## Problem

CI's VM Agent Test job runs `go test -race ./...`. One package, `internal/server`, took
584.996 s on main at 047d3fca2 (run 52526151913) and 600.486 s at a7fae4e5d (run 52518669703),
against go test's default 10-minute limit for one package run. A run of PR #3366 hit the limit
(`panic: test timed out after 10m0s`) and passed on a re-run. Every new test pushes it further.

## Measurement (local, 8 CPUs, `go test -race -json -count=1 ./internal/server` at 047d3fca2)

- 1068 top-level tests, 588.98 s. The sum of per-test times (588.9 s) equals the package time:
  the tests run one after another.
- Top ten: TestMoreFilesThanAListingHolds 41.3 s, TestSleepAndWakeUseTheDeliveredLimitAboveTheAgentFallback
  32.7 s, TestMovedAndEditedCommittedFileIsNeverLeftOut 23.8 s, TestWIPBundleUsesLiveRemoteHistory
  21.6 s, TestApprovedCommandCancelTimeoutAndCapacity 16.2 s, TestFreshlyClonedWorkspaceRootRemainsDeletable
  10.7 s, TestSaveOnPushedBranchDoesNotNeedTheGitHost 8.0 s, TestGitHostFailureDuringWakeLeavesTheSaveRecoverable
  7.2 s, TestHibernateSessionSnapshotCompletesWhenHomeOverflowsBudget 7.0 s,
  TestWakeDownloadsASaveThatTakesLongerThanACallbackMay 6.5 s. Together 175 s (30%).
- No two or three tests dominate. The first two run at a volume limit like #3359's moved test
  (74 s together, 13%); a few smaller budget tests are similar. Moving the top two leaves about
  515 s (86% of the limit); moving all ten slowest still leaves about 414 s (69%). The rest is a
  tail of about 1060 tests.
- Two local failures (TestSnapshotClaudeInstallDoesNotConsumeStateBudget,
  TestSnapshotCaptureSkipsRegenerableHomeCaches) come from this workspace's own Codex hooks in the
  home folder and pass on CI. Not part of this change.

## Choice

Option (a), moving tests out of the race run as #3359 did, would buy about 74 s once and drop race
coverage for those two tests; growth in the tail would reach the limit again. Option (b): split
the package's race run into two shards by test name, `^Test[A-M]` (492 tests, ~298 s locally)
and `^Test[N-Z]` (576 tests, ~290 s), each its own go test run with its own 10-minute timeout,
behind a check that fails if a test is in no shard or in both.

## Checklist

- [x] `scripts/ci/vm-agent-race-shards.sh` (`others`, `check`, `shards`), using go test's own
      matcher (`go test -list`) for the check; `shards` runs every pattern in the list, one go test
      run each, and goes on after a failing shard (validator H1: no hardcoded shard steps)
- [x] ci.yml: three steps replace `go test -race ./...`, the later two with `if: !cancelled()` so
      one CI round reports every failure; path filter includes the script
- [x] go-specialist LOWs: test names with non-ASCII letters are checked (`TestÉclair` is listed as
      in no shard); benchmarks are not listed, since the race run never ran them
- [x] Check fails on a controlled gap (`Test_shardGap`, `Test0ShardGap` listed as in no shard),
      on overlapping patterns (`^Test[A-N]` lists all 41 `TestN*` tests as in both) and on a
      compile error; passes on the real package (492 + 576 = 1068)
- [x] `shards` with a deliberately failing first shard runs the second and exits 1
- [x] CI on the branch (run 52539776453, e5e7171ce, VM Agent Test passed 14:34:11-14:49:36Z):
      others 2m28s; check 19s (492 + 576 = 1068 listed); shard A-M `ok ... 298.795s`, shard N-Z
      `ok ... 286.205s` (both real runs, not `(cached)`); job 15m25s against 25 min (main's job
      took 14m43s at 047d3fca2, where the single race step took 12m04s)
- [x] Before/after numbers in the PR (one batched body edit, with the video record)
- [x] `TestSleepRetriesConversationAtUncompressedLimit` (reported slow on another branch) is
      `//go:build !race`, so it is in neither shard: `go test -race -list` omits it and plain
      `-list` shows it. It runs alone in the non-race snapshot step (`-timeout=8m`): 102.4 s in
      this run. Slow, not hung (another agent saw io.Copy still moving data at ~2m40s for four
      subtests on a 150-175 MiB/s disk), so no backlog task.

## Throughput (rule 81)

Before: one run of 585-600 s against 600 s (0-2.5% margin). After, measured in CI: 298.8 s
(301 s / 50% left) and 286.2 s (314 s / 52% left). With #3351 counted (+26 tests / +46 s in A-M,
+10 / +24 s in N-Z, measured locally by its author): about 344 s and 314 s, so 256 s (43%) and
286 s (48%) left. At the current tail growth a shard nears
the limit only after the package roughly doubles; the script's comment says to add a shard or move
a boundary letter then. The job grows by the other packages' slowest run (~110 s), because they
no longer overlap internal/server: measured 15m25s against main's 14m43s. The job limit stays
25 min.
