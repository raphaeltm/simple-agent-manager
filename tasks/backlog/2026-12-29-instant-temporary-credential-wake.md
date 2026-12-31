# Re-sleep an uncommitted Instant wake after temporary credential failure

## Problem and evidence

The shared VM agent retries a control-plane credential request within a bounded
deadline and retains the saved ACP session on exhaustion. Its restore endpoint
then returns HTTP 503 with `status: temporary_failure` and
`reason: agent_credential_unavailable` instead of degrading to a fresh session.

`VmAgentContainer.wakeFromSnapshot` currently sends every non-2xx restore response
through `degradeRecovery('restore_http')`. At the existing Instant recovery cap,
`exhaustRecovery` invokes `persistRuntimeRecoveryFailed`, which fails the task.
Consequently a longer outage can still fail an Instant conversation despite an
unexpired sleeping snapshot. This is separate from the rented-VM TaskRunner fix.

Coordinate with the Instant lifecycle work (#3365, #3369) before edits. The
shared retry/resume-preservation change has no container-DO changes.

## Acceptance

- [ ] Reproduce through the real Instant request/recovery path on real SQL, with
      the snapshot still asleep and the restored agent never having taken a turn.
- [ ] Reuse the existing sleep/credential-retirement lifecycle safely, fencing
      exact runtime incarnation, snapshot generation, ownership and terminal intent.
- [ ] Keep original message/event queued, save intact and task nonterminal.
- [ ] Retain a bounded failure burst/cooldown and expiry; do not reset attempts
      on each re-sleep or allow an endless cold-container loop.
- [ ] Keep cancellation, supersession, membership and snapshot-expiry refusal.
- [ ] Verify first starts without a saved snapshot keep their own startup policy.
- [ ] Prove guards discriminating, stage on staging2 with annotated MP4, clean up.

Rule 61 inventory: shared fetch retry reaches VM and standalone; the TaskRunner
sleep rollback is VM-only. This backlog covers Instant's different recovery owner.
