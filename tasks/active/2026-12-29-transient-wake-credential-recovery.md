# Retain a sleeping conversation across a temporary credential failure

## Problem

A short control-plane outage during a VM wake can discard the saved harness resume
attempt and permanently fail the conversation. Restore completion also clears sleep
eligibility before the task handoff commits.

## Research and preflight

Cross-component, business-logic, security-sensitive and documentation change. No new
external API or dependency. Preserve exact attempt, task/source, membership, event
and expiry authority; temporary failure is not evidence that a save is invalid.

Data flow: queued event/message → `ensureSessionRecovery` → snapshot claim → TaskRunner
`handleAgentSession` → bootstrap → VM restore → `SessionHost.RestoreAgent` →
`fetchAgentKey` → authenticated agent-key callback. Completion returns via bootstrap,
snapshot completion and `transitionToInProgress`; failed attempts use `failTask` and
`failRecoveryLifecycle`. Instant uses the same host credential fetch but its own
container recovery/commit, without the VM TaskRunner handoff.

Findings to address:

- Credential fetch has no retry; selection erases the error category. The server
  degrades every failed restore and clears both live and persisted ACP identity.
- Delivery tests agent terminal status before its uncommitted-wake hold. An error
  mirror during startup can fail the event batch and revoke the wake itself.
- `completeSessionSnapshotRecoveryGeneration` clears sleep markers and resets the
  failure budget before the task commits. The restore-result callback only records
  diagnostics: its timestamp alone does not establish that it cleared those markers.
- Cleanup detaches only `waking`, while a precommit failure may be `restored`.
- Existing bounds: snapshot recovery burst cap, clean-failure decay and save expiry;
  TaskRunner restore deadline. Move success resets to the real success boundary.

Verification depth: bounded transition model and TLC for error-report/delivery,
restore/commit/failure and cancellation/supersession interleavings before implementing.
Real D1/ProjectData SQLite tests replay the schedules. TLC explored 430 distinct
states at cap 2 and 645 at cap 3 with safety, liveness and deadlock checks passing.
Old delivery ordering, early marker clearing and early budget reset each produce
the intended invariant counterexample. Model files/results will be linked in PR evidence.

Confirmed against main: real bootstrap's startup-error write makes delivery fail
the original event before the wake hold; a four-second D1 handoff write failure
after real restore completion makes the task fail because the sleep markers were
cleared. The restore-result diagnostic callback itself does not clear them.

Overlap: inspect #3340/#3354 (credential forwarding); #3374 must land first;
#3351 became #3391 (restart), agent contacted. Merge main after #3391. No migration
planned. No raw production logs or identifiers belong in this public record.

## Checklist and acceptance

- [x] Reproduce failed event delivery during credential-start failure on current main.
- [x] Model the handoff/failure orders and resolve counterexamples.
- [x] Reuse callbackretry for bounded credential retries; permanent cases stop at once.
- [x] Keep saved ACP identity on temporary restore failure; never start fresh for it.
- [x] Hold original event/message until handoff commit, including error mirrors.
- [x] Retain sleep eligibility/budget until commit; failed replacement detaches safely.
- [x] Re-wake through the real path and test burst cap plus permanent authority controls.
- [x] Drive several seconds of database failure on real SQL and prove tests red on main;
      remove each new guard separately and record the red test.
- [x] Check first starts, Instant and old-agent API compatibility. Instant's separate
      exhaustion behavior remains; coordinated owner will follow up after #3369 and this
      PR (`tasks/backlog/2026-12-29-instant-temporary-credential-wake.md`).
- [x] Document retry schedule and worst-case latency; update behavior docs.
- [x] Complete lint/typecheck/test/build and local specialist/task-completion review.
- [ ] Verify normal and controlled-failure rented-VM wakes on staging2 through installer;
      clean resources immediately; upload annotated MP4.
- [ ] Finish PR/CI/CodeRabbit gates, merge and watch main CI. Never release production.
- [x] Add PR/proof note to original incident idea and leave it open; record post-release
      check for authority-revoked task failures after temporary database errors.

## References

Rules 49, 54, 58, 61, 66, 67, 81; `vm-wake-event-delivery-handoff.test.ts`;
`session-snapshot-recovery-budget.ts`; `callbackretry/retry.go`.

## Validation checkpoint

PR #3392. Combined candidate includes restart #3391 head cbc15d21f for one live
proof; it still waits for #3391 and #3374 to land first. The combined real-SQL wake
suite passes all 34 cases. All 14 new implementation guard mutations fail their
intended tests and are restored. Final Go and Cloudflare specialists found no
blocking defect; their extra contract, truncated-response and persisted-context
assertions are included. Lint, typecheck and build pass. Full serial unit tests,
isolated full Go server tests, live staging2 proof and task-completion review remain.

The full server suite inherited external Codex state and failed six existing
home-capture controls; clearing that override makes all six pass. Follow-up:
`tasks/backlog/2026-12-29-isolate-snapshot-test-state-roots.md`.

Credential lookup is bounded by 30 seconds total/six requests, five seconds each,
with jittered waits 1–1.5, 2–3, 4–6, 5–7.5 and 5–7.5 seconds, clipped at the total
deadline. Generic restore request/retry decisions retain an existing envelope of
up to 30 minutes from first restore admission (20-minute admission deadline plus
a final capabilities/restore pair at five minutes each), excluding control-plane
I/O and asynchronous bootstrap/finalization. No unconditional wall-clock wake
bound exists if D1/DO calls or alarm delivery are unavailable. Explicit cached
credential exhaustion stops that attempt immediately and invokes safe re-sleep.

Final local validation: 39/39 workspace test tasks pass (serial full run), lint22/22,
typecheck36/36, build18/18. Full isolated VM server passes in801.168s; full ACP passes
in167.092s. Combined startup/wake/restart race checks pass. The combined real-SQL
wake suite passes44 cases, and189 affected SQL/sleep cases pass. All28 ownership,
classification, deadline and atomicity mutations fail intended behavioral assertions.
The gateway file split preserves69/69 tokenized declarations and function bodies.
Local reviews are complete with no unresolved findings. Staging2, evidence, CI,
CodeRabbit, prerequisite merge and final workflow reconciliation remain pending.

Restart integration updated to cbc15d21f after #3374 merged. Its startup resolution
matches this candidate; differences in production files are explanatory comments.
The added wake-takeover/restart-record regression passes with the race detector
(1.546s), proving the wake turn closes its remembered first-turn record.

CI reconciliation found two older Workers fixtures that treated restore completion as
handoff completion, and one permanent eviction refusal that became eligible to
re-sleep while the retained markers remained. The refusal now uses the existing
named authority error (with its original message) and persists a no-re-sleep intent
with failure cleanup. A fresh authorized claim resets that intent; replay of the
same claim keeps it. Real SQL controls abort the failed-task write, evict the DO,
and verify replay still stops the revoked wake. Checkpoint preparation returns409
until the committed handoff, then a new real checkpoint succeeds. The final affected
wake suite passes98 cases and eight eviction SQL controls; API lint/typecheck pass.
A final handoff compare-and-set refusal also records positive supersession; a real
SQL interleaving proves it stops the old wake. All six added authority guard
mutations fail their intended assertions and are restored (34 total mutations).

## Actual-main integration checkpoint (2026-12-30)

Restart #3391 landed as `0a52527e8`; the actual main merge is integrated. Its
gateway/config and reference-document conflicts preserve the reviewed split and
credential section. VM-agent and API production source is byte-identical to the
previously tested candidate. Both independent merge reviewers found no blockers.

After rebuilding shared dependencies, the six-file real-SQL integration run passes
134/134 tests; schedule admission passes 7/7. Root lint22/22, typecheck36/36 and
build18/18 pass. Darwin ARM64 build, full Go vet and affected config/ACP/server
race tests pass. Prior CI passed all source checks, including SonarCloud; its
remaining failure is the required staging recording, also reflected by the
aggregate evidence gate. No production deployment has been performed.

Staging2 is reserved after the Mac overnight run. Verification will use a fresh
owned rented VM and the test-user account, preserving all other users' resources.
First verify ordinary sleep/wake directly against staging. Then configure only the
owned VM's localhost forwarder, confirm the agent build is unchanged, and exercise
one four-second credential-request HTTP 503 window. No shared database load or
shipping fault switch is used. A failed database write during handoff is proven
only by the local test on the real migrated SQL schema. Record both live flows and
cleanup; delete owned workspaces, VM and project in the same reservation. The
longer fault experiment is skipped. Final coordinator clearance after the Mac
releases staging2, live proof, CI and merge remain outstanding.
