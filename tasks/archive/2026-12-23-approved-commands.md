# Approved workspace commands

Give project owners a way to review named commands for a chat. Allow an agent to
request one step at a time and unlock commands using reserved secrets only after
all prerequisites pass on the same clean Git commit. V1 assumes trusted workspace
code and low-risk secrets. A running process in this workspace can access them.

## Research and impact

Cross-component, business logic, security, UI and public API change. The existing
secret-exec-tools.ts accepts caller-supplied commands. Reuse management transport
and process lifecycle in mcp_secret_exec.go, never the general secret lookup or
output capture for this capability. Use a separate approval operation (precedent
ops-action-tools.ts) and inbox review. The chat is the scope across sleep.
Workspace generations only identify live attempts and authenticate VM callbacks.
See the secret execution guide, rules 10, 13, 17, 23, 34, 35, 43 and 62.

## Implementation and acceptance

- [x] Define shared contracts and test validation, dependency graphs, supersession
      and same-commit eligibility including multiple prerequisites.
- [x] Add owner review of immutable proposals, revision-specific encrypted keys,
      repeatable grants, decline/revoke, D1 attempts and atomic admission.
- [x] Wire workspace MCP list/propose/run/status/cancel and the authenticated VM
      start, status, cancel, just-in-time authorization and completion routes.
- [x] Check Git at launch, after setup and on completion. Exclude dirty results.
      Reject stale attempts. Preserve completed passes across a clean wake.
- [x] Run setup without the key. Restrict key delivery to the approved executable,
      suppress raw keyed output before capture, prevent generic secret resolution.
- [x] Add phone-friendly inbox review, chat status, run history, revocation,
      safe outcomes, notifications and user docs.
- [x] Prove the real request path, independent requests and denied shortcuts,
      changed commits, failed reruns, rotation, scope, cancellation and lost replies.
- [x] Run quality checks and specialist review. Exercise staging on a fresh VM
      with a disposable key. Verify heartbeat, approval, blocked direct run,
      authorized repeat, redaction, wake and revoke. Clean up afterwards.

## Verification

[PR 3245](https://github.com/raphaeltm/simple-agent-manager/pull/3245) contains
the trace, review outcomes, screenshot links and staging evidence. Workspace
typecheck, lint, test and build passed, along with Go tests, race checks, vet,
Worker integration tests and desktop/mobile Playwright. The first VM trial
identified missing initial generation assignment. Added regression coverage
for fresh placements and legacy rotation.

Staging runtime 905d9ffd0 received heartbeats from a newly provisioned VM.
A real agent proposed and requested commands separately. Browser approval,
early refusal, setup without a key, keyed execution with suppressed output,
dirty checkout refusal, reuse after sleep on the same commit, supersession
on a failed rerun, cancellation and revocation all passed. Verified cleanup
of project, VM, runs and temporary feature override. No production changes.
