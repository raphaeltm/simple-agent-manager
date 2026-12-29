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
Real D1/ProjectData SQLite tests replay the schedules. Model evidence pending.

Overlap: inspect #3340/#3354 (credential forwarding); #3374 must land first;
#3351 became #3391 (restart), agent contacted. Merge main after #3391. No migration
planned. No raw production logs or identifiers belong in this public record.

## Checklist and acceptance

- [ ] Reproduce failed event delivery during credential-start failure on current main.
- [ ] Model the handoff/failure orders and resolve counterexamples.
- [ ] Reuse callbackretry for bounded credential retries; permanent cases stop at once.
- [ ] Keep saved ACP identity on temporary restore failure; never start fresh for it.
- [ ] Hold original event/message until handoff commit, including error mirrors.
- [ ] Retain sleep eligibility/budget until commit; failed replacement detaches safely.
- [ ] Re-wake through the real path and test burst cap plus permanent authority controls.
- [ ] Drive several seconds of database failure on real SQL and prove tests red on main;
      remove each new guard separately and record the red test.
- [ ] Check first starts, Instant and old-agent API compatibility.
- [ ] Document retry schedule and worst-case latency; update behavior docs.
- [ ] Complete lint/typecheck/test/build and specialist/task-completion review.
- [ ] Verify normal and controlled-failure rented-VM wakes on staging2 through installer;
      clean resources immediately; upload annotated MP4.
- [ ] Finish PR/CI/CodeRabbit gates, merge and watch main CI. Never release production.
- [ ] Add PR/proof note to original incident idea and leave it open; record post-release
      check for authority-revoked task failures after temporary database errors.

## References

Rules 49, 54, 58, 61, 66, 67, 81; `vm-wake-event-delivery-handoff.test.ts`;
`session-snapshot-recovery-budget.ts`; `callbackretry/retry.go`.
