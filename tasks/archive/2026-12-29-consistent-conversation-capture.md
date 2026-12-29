# Consistent conversation capture

## Problem and scope

A harness appending during required HOME capture makes container tar fail. The failed artifact is discarded, losing all saved conversation state. Fix capture on current main (521dbef65, includes #3347); leave restore unchanged. Production releases remain owner-approved.

## Research and preflight

Class: business-logic-change, infra-change. `session_snapshot_capture.go` captures required HOME before WIP and optional HOME. `session_snapshot_home_source.go` runs container tar and streams local files. Container tar rejects changing required files; local files currently pin size and pad short reads. `session_snapshot_home_archiver.go` groups entries and owns archive writing. `session_snapshot_home_tiers_test.go` supplies real hibernate/upload/restore round trips. Existing mutation refusal is a required negative control. Rules 78, 61, 54, 27 and 81 apply.

Invariants: no changed or incomplete required conversation is published; permanent inconsistency fails visibly; failed attempts leave no archive or metadata; credential exclusions, budgets and conversation-first order stay unchanged. Both container VM and standalone Instant must use the same retry owner. No archive-format or restore-contract changes, so old saves remain readable. Fresh VM staging must verify the resolved content-hash agent release.

Implementation: discard and rebuild required HOME on a recognized consistency failure, with a deadline starting at the first failure and a configurable wait between retries. Re-inventory on each attempt. Preserve non-consistency failures. Check standalone file identity/size/mtime across reading. Every required JSONL file must end at a record boundary, including small older transcripts; retry incomplete last records rather than dropping them. Model the read/write/retry ordering before implementation.

## Checklist

- [x] Reproduce current main through hibernate capture for Claude and Codex, container and standalone.
- [x] Check bounded consistency model and connect its properties to real tests.
- [x] Implement shared deadline-bounded retry, mutation detection and record-boundary guard.
- [x] Test append then pause, partial last record then completion, continuous mutation, read failures, cancellation and cleanup. Restore and compare exact transcript.
- [x] Run regression tests against old code and fixed code; retain changing-required-state refusal.
- [x] Validate configuration, documentation, build, lint and relevant suites.
- [x] Local specialist and completion review; resolve findings.
- [x] Fresh VM installation-service staging save while writing, wake/compare, heartbeat/version evidence, cleanup and annotated MP4.
- [ ] PR, CI, CodeRabbit request/wait, merge and main CI.
- [x] Add PR note to existing idea; leave it open pending release/incident verification.

## Acceptance and release follow-up

Available/none capture restores a valid transcript without a torn last record after writes pause, for both agent layouts and runtimes. Required state that never stabilizes still fails within the documented bound. PR must show throughput arithmetic at the outer probable input limit, including retry waits, and executed test results.

After the owner-approved release, check privately that incident signature a637426a8a6d5a19 gains no new "changed while being read" occurrences on the new agent release. An absence of traffic is inconclusive. Keep idea 01MA0FNKXS9MQERAQJSVG9Z7DP open until the fix ships and recurrence stops. Do not copy raw operational data into public artifacts.

## Correctness evidence

Before implementation: TLC 2026.12.27.014309, Java 17.0.21, `java -cp tla2tools.jar tlc2.TLC -workers 1 -config HomeCapture.cfg HomeCapture.tla`: PASS, 293 generated / 146 distinct states, depth 13, no queued states, no deadlock or invariant/liveness error. Model and configs: `packages/vm-agent/internal/server/testdata/home_capture_consistency/`. `HomeCaptureUnsafe.cfg` deliberately accepts unchecked reads and fails `Consistent` in five states: begin → append → accept dirty read → publish. Stable input reaches publish, so the safety check is nonvacuous.

Scope: one required transcript, three bounded append/complete edges, three abstract deadline ticks. `Check` models successful tar exit or the local post-read metadata check plus newline boundary. A write after `Check` does not invalidate already captured bytes. Fair execution of reads/retries and a progressing deadline clock match the process/context contract. Payload bytes, multiple files, filesystem metadata behavior and actual time are outside the model; real capture/restore tests cover those boundaries. A finite model does not verify the implementation.

| Property                                      | Enforcement                                                                                                         | Regression                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only consistent complete records publish      | required stream refuses tar errors / local changed identity,size,mtime; every required JSONL requires final newline | `TestSleepRetriesAConversationThatGrowsDuringCapture`, `TestSleepWaitsForTheLastConversationRecord`, `TestSleepWaitsForOtherRequiredConversationRecords` |
| Permanent inconsistency terminates visibly    | extra retry deadline begins once at first failure; parent deadline wins; failed archive discarded                   | `TestSleepRefusesConversationStateThatNeverStabilizes`                                                                                                   |
| No attempt leaks committed groups or metadata | fresh archiver and inventory per retry; discard before next attempt                                                 | exact restored bytes, one temp archive per attempt and none after refusal                                                                                |

Eight new success cases failed on old behavior before implementation: both layouts' container cases produced degraded/home-skipped with tar mutation; standalone accepted the older prefix and never retried. After implementation those eight cases passed (6.869 s). The old changing-required-state rejection test remains unchanged. Full local lint, type, build and test suites passed, including 39/39 repository tasks. All required local specialist findings were addressed; Codex reported no findings and fresh Sonar analysis reported zero new issues. PR #3359 remains subject to final CI and merge gates.

## Work bounds (rule 81)

The first required capture keeps the existing operation deadline (default 15 min). Only a recognized consistency failure starts `SESSION_SNAPSHOT_HOME_RETRY_TIMEOUT` (agent default 2 min). `SESSION_SNAPSHOT_HOME_RETRY_INTERVAL` (default 250 ms) waits between attempts; there is no attempt count cap. Each attempt re-inventories and rereads required harness state only, in batches, never repository history or optional HOME. No failed attempt uploads HOME. The parent deadline wins, and container pipe cleanup retains the existing callback timeout (`WaitDelay`, default 5 s).

At the default outer save limits (1 GiB encoded / 2 GiB uncompressed), a fresh full 2 GiB reread needs about 17.1 MiB/s to fit a 120 s retry window after its 250 ms wait; a 128 MiB transcript needs about 1.07 MiB/s. Slower or continuously changing required state fails visibly; no promise of success without enough quiet time. After the first detected failure, wall time is bounded by the smaller remaining operation deadline / 120 s, plus up to the existing 5 s container pipe cleanup and local filesystem call latency. The existing total operation remains 15 min; retries cannot renew it. Operators can tune the VM-agent process settings for slower storage. Progress heartbeats continue over the whole retry window. Successful consistency does not imply a save that exceeds the unchanged byte limit fits.

`TestSleepRetriesConversationAtUncompressedLimit` streams about 2,147,417,000 bytes per case through the real capture→retry→upload→restore path for both Claude/Codex and standalone/container. Native JSONL record envelopes are repeated without keeping GiB strings in memory; the restored size and SHA-256 must match every byte and the final record boundary. All four passed in 145.235 s total. Stable retry plus the remainder of save took 18.538/11.560 s (Claude standalone/container) and 10.980/10.911 s (Codex standalone/container): measured 110.5–187.7 MiB/s locally. This is local implementation evidence, not a fractional-CPU Instant performance claim. The interval/deadline and 150 ms permanent-writer tests prove refusal stays finite; a scheduled timer cancellation control uses a real timer created before cancelling the parent.

Review changes: apply record-boundary validation independently of conversation ownership; preserve read/encoder failures ahead of simultaneous tar mutation; extend default retry budget for slow large reads. `TestTarMutationDoesNotHideAReadOrArchiveWriteFailure` controls both ordinary tar exit 1 and simultaneous ENOSPC/short-read errors. Existing synthetic transcript fixtures now include record boundaries; restore itself continues accepting legacy archives.

CI runs the nearly-2-GiB volume fixture in a separate normal-build step (`ci.yml`, eight-minute test cap) to measure the production codec. The file has a `!race` build constraint; all smaller writer/error/cancellation interleavings stay in the race suite, including non-current required transcripts. A trial instrumented 2-GiB read was cancelled after 3m33s of CPU work in its first read; that instrumentation throughput does not represent the production binary. The existing VM test job gets a 25-minute cap to accommodate the explicit volume proof and normal-build compilation. Discovery checks confirm the volume test is present in normal builds and the interleaving tests remain present under `-race`.

Local review: go-specialist, test-engineer and task-completion-validator findings addressed; constitution validation passed; environment and documentation reviewers verified the process-only settings are separated from forwarded launch controls. Five temporary code mutations independently produced assertion failures for retry, local mutation detection, JSONL boundary, non-current transcript coverage and blanket tar-status ignoring. No mutation was left in the candidate.

## Staging verification and delivery

The staging2 installation service deployed `207b2a8a6`. A fresh VM reported the expected content-hash agent release and a heartbeat. The disposable Claude chat generated a separate native transcript below the optional-state threshold, appended records, then held a partial last record while the controller invoked Sleep. Required HOME capture spent 14.714 s in the writer window and completed available/none. Wake restored all 1,380,352 bytes with the exact expected SHA-256, valid JSONL and a final newline; the original native chat remembered its pre-sleep phrase. The local automated suite separately covers both Claude/Codex layouts and both runtimes, including tar mutation, large inputs and bounded refusal.

Both test workspaces and nodes and the disposable project were deleted; authenticated inventory confirmed zero remaining test nodes. The staging slot was released. The initial Codex test could not start because that staging account has no Codex provider connection; its configured Claude connection was used without changing owner credentials. An initial installation-service bootstrap stop succeeded on one bounded retry. No production deployment ran.

Annotated evidence: [project Library MP4](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB0C336PME9S2CQNW5RN4HJ5). The final clip explicitly reads stored live-run verification and cleanup results. PR #3359 contains the generated current-head evidence record and remaining CI/merge state. This final task-document update changes no deployed code or VM-agent build input.
