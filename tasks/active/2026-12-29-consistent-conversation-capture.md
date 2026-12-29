# Consistent conversation capture

## Problem and scope

A harness appending during required HOME capture makes container tar fail. The failed artifact is discarded, losing all saved conversation state. Fix capture on current main (521dbef65, includes #3347); leave restore unchanged. Production releases remain owner-approved.

## Research and preflight

Class: business-logic-change, infra-change. `session_snapshot_capture.go` captures required HOME before WIP and optional HOME. `session_snapshot_home_source.go` runs container tar and streams local files. Container tar rejects changing required files; local files currently pin size and pad short reads. `session_snapshot_home_archiver.go` groups entries and owns archive writing. `session_snapshot_home_tiers_test.go` supplies real hibernate/upload/restore round trips. Existing mutation refusal is a required negative control. Rules 78, 61, 54, 27 and 81 apply.

Invariants: no changed or incomplete required conversation is published; permanent inconsistency fails visibly; failed attempts leave no archive or metadata; credential exclusions, budgets and conversation-first order stay unchanged. Both container VM and standalone Instant must use the same retry owner. No archive-format or restore-contract changes, so old saves remain readable. Fresh VM staging must verify the resolved content-hash agent release.

Proposed approach: discard and rebuild required HOME on a recognized consistency failure, with a deadline starting at the first failure and a configurable wait between retries. Re-inventory on each attempt. Preserve non-consistency failures. Check standalone file identity/size/mtime across reading. Check the active JSONL transcript ends at a record boundary; retry incomplete last records rather than dropping them. Model the read/write/retry ordering before implementation.

## Checklist

- [x] Reproduce current main through hibernate capture for Claude and Codex, container and standalone.
- [x] Check bounded consistency model and connect its properties to real tests.
- [x] Implement shared deadline-bounded retry, mutation detection and record-boundary guard.
- [ ] Test append then pause, partial last record then completion, continuous mutation, read failures, cancellation and cleanup. Restore and compare exact transcript.
- [ ] Run regression tests against old code and fixed code; retain changing-required-state refusal.
- [ ] Validate configuration, documentation, build, lint and relevant suites.
- [ ] Local specialist and completion review; resolve findings.
- [ ] Fresh VM installation-service staging save while writing, wake/compare, heartbeat/version evidence, cleanup and annotated MP4.
- [ ] PR, CI, CodeRabbit request/wait, merge and main CI.
- [ ] Add PR note to existing idea; leave it open pending release/incident verification.

## Acceptance and release follow-up

Available/none capture restores a valid transcript without a torn last record after writes pause, for both agent layouts and runtimes. Required state that never stabilizes still fails within the documented bound. PR must show throughput arithmetic at the outer probable input limit, including retry waits, and executed test results.

After the owner-approved release, check privately that incident signature a637426a8a6d5a19 gains no new "changed while being read" occurrences on the new agent release. An absence of traffic is inconclusive. Keep idea 01MA0FNKXS9MQERAQJSVG9Z7DP open until the fix ships and recurrence stops. Do not copy raw operational data into public artifacts.

## Correctness evidence

Before implementation: TLC 2026.12.27.014309, Java 17.0.21, `java -cp tla2tools.jar tlc2.TLC -workers 1 -config HomeCapture.cfg HomeCapture.tla`: PASS, 293 generated / 146 distinct states, depth 13, no queued states, no deadlock or invariant/liveness error. Model and configs: `packages/vm-agent/internal/server/testdata/home_capture_consistency/`. `HomeCaptureUnsafe.cfg` deliberately accepts unchecked reads and fails `Consistent` in five states: begin → append → accept dirty read → publish. Stable input reaches publish, so the safety check is nonvacuous.

Scope: one required transcript, three bounded append/complete edges, three abstract deadline ticks. `Check` models successful tar exit or the local post-read metadata check plus newline boundary. A write after `Check` does not invalidate already captured bytes. Fair execution of reads/retries and a progressing deadline clock match the process/context contract. Payload bytes, multiple files, filesystem metadata behavior and actual time are outside the model; real capture/restore tests cover those boundaries. A finite model does not verify the implementation.

| Property | Enforcement | Regression |
| --- | --- | --- |
| Only consistent complete records publish | required stream refuses tar errors / local changed identity,size,mtime; owned active JSONL requires final newline | `TestSleepRetriesAConversationThatGrowsDuringCapture`, `TestSleepWaitsForTheLastConversationRecord` |
| Permanent inconsistency terminates visibly | extra retry deadline begins once at first failure; parent deadline wins; failed archive discarded | `TestSleepRefusesConversationStateThatNeverStabilizes` |
| No attempt leaks committed groups or metadata | fresh archiver and inventory per retry; discard before next attempt | exact restored bytes, one temp archive per attempt and none after refusal |

Eight new success cases failed on old behavior before implementation: both layouts' container cases produced degraded/home-skipped with tar mutation; standalone accepted the older prefix and never retried. After implementation those eight cases passed (6.869 s). The old changing-required-state rejection test remains unchanged. Full test/review/staging results will be added when complete.

## Work bounds (rule 81)

The first required capture keeps the existing operation deadline (default 15 min). Only a recognized consistency failure starts `SESSION_SNAPSHOT_HOME_RETRY_TIMEOUT` (agent default 30 s). `SESSION_SNAPSHOT_HOME_RETRY_INTERVAL` (default 250 ms) waits between attempts; there is no attempt count cap. Each attempt re-inventories and rereads required harness state only, in batches, never repository history or optional HOME. No failed attempt uploads HOME. The parent deadline wins, and container pipe cleanup retains the existing callback timeout (`WaitDelay`, default 5 s).

At the default outer save limits (1 GiB encoded / 2 GiB uncompressed), a fresh full 2 GiB reread needs about 68.8 MiB/s to fit a 30 s retry window after its 250 ms wait; a 128 MiB transcript needs about 4.3 MiB/s. Slower or continuously changing required state fails visibly; no promise of success without enough quiet time. After the first detected failure, wall time is bounded by the smaller remaining operation deadline / 30 s, plus up to the existing 5 s container pipe cleanup and local filesystem call latency. The existing total operation remains 15 min; retries cannot renew it. Operators can tune the VM-agent process settings for slower storage. Progress heartbeats continue over the whole retry window. Successful consistency does not imply a save that exceeds the unchanged byte limit fits.
