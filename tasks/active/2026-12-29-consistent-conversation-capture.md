# Consistent conversation capture

## Problem and scope

A harness appending during required HOME capture makes container tar fail. The failed artifact is discarded, losing all saved conversation state. Fix capture on current main (521dbef65, includes #3347); leave restore unchanged. Production releases remain owner-approved.

## Research and preflight

Class: business-logic-change, infra-change. `session_snapshot_capture.go` captures required HOME before WIP and optional HOME. `session_snapshot_home_source.go` runs container tar and streams local files. Container tar rejects changing required files; local files currently pin size and pad short reads. `session_snapshot_home_archiver.go` groups entries and owns archive writing. `session_snapshot_home_tiers_test.go` supplies real hibernate/upload/restore round trips. Existing mutation refusal is a required negative control. Rules 78, 61, 54, 27 and 81 apply.

Invariants: no changed or incomplete required conversation is published; permanent inconsistency fails visibly; failed attempts leave no archive or metadata; credential exclusions, budgets and conversation-first order stay unchanged. Both container VM and standalone Instant must use the same retry owner. No archive-format or restore-contract changes, so old saves remain readable. Fresh VM staging must verify the resolved content-hash agent release.

Proposed approach: discard and rebuild required HOME on a recognized consistency failure, with a deadline starting at the first failure and a configurable wait between retries. Re-inventory on each attempt. Preserve non-consistency failures. Check standalone file identity/size/mtime across reading. Check the active JSONL transcript ends at a record boundary; retry incomplete last records rather than dropping them. Model the read/write/retry ordering before implementation.

## Checklist

- [ ] Reproduce current main through hibernate capture for Claude and Codex, container and standalone.
- [ ] Check bounded consistency model and connect its properties to real tests.
- [ ] Implement shared deadline-bounded retry, mutation detection and record-boundary guard.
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
