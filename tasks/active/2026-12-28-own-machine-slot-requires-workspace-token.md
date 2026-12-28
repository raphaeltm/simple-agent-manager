# A chat on an own machine starts only with its workspace's own token

## Problem

The agent inside an own-machine slot (`packages/vm-agent`, standalone role, started by the machine
service) is started with a slot-scoped start-up value in `CALLBACK_TOKEN`
(`internal/machine/slots.go` `environment()`). Several readers in the slot agent use the agent's
start-up value whenever a workspace has no token of its own. On a rented VM that start-up value is
the node's credential and the behaviour is intended. In a slot it is not a workspace credential, and
no reader should treat it as one.

In a slot, a workspace without its own token must stop the chat's start with a stored reason the
person can see, and a normal SAM action (restart or rebuild of the workspace, or a new create) must
bring it back. Rented VMs and Instant keep today's behaviour.

Details of the reasoning are on idea 01MATRZ4F0CXJC1EDZR7DK17CX (private).

## Research Findings

- Slot marker: every machine service sets `SAM_SLOT_BROKER_SOCKET` in a slot's environment
  (`internal/machine/slot_ports.go`, `slots.go` `environment()`); rented VMs and Instant never do.
  Existing machines already set it, so no new variable is needed.
- Seeding: `server/workspace_bootstrap.go` `initializeBootWorkspace` seeds the boot workspace's
  `CallbackToken` from `cfg.CallbackToken` (line 36) and, on resume, `firstNonEmpty(meta.CallbackToken,
cfg.CallbackToken)` (line 65).
- Readers that substitute the start-up value: `callbackTokenForWorkspace`
  (`workspace_provisioning.go`), `approvedCommandToken` (`approved_commands_callbacks.go:31`),
  eviction delivery (`eviction.go:117`), git credential callback auth
  (`git_credential_callback_auth.go:76`), `git_credential.go:263`.
- Session hosts copy `callbackTokenForWorkspace` (`session_host_config.go:90`); the platform AI
  proxy injection uses the host's token (`acp/session_host_startup.go` `injectPlatformProxyCredential`).
- Recovery paths that deliver the workspace token to a slot: create (`machine/server.go` `handOver`
  forwards SAM's create body), restart and rebuild (`machine/deletion.go` `restartWorkspace` →
  slot reprovision `workspaceReprovisionRequest.CallbackToken`, adopted unconditionally), snapshot
  restore (`session_snapshot.go` `workspaceCallbackToken`). Renewal needs a current token, so it
  cannot recover from none.

## Implementation Checklist

- [x] Config: `MachineSlot` (true when `SAM_SLOT_BROKER_SOCKET` is set), documented
- [x] `initializeBootWorkspace`: in a slot, never seed from `cfg.CallbackToken`
- [x] One helper for "this workspace's own token, or the start-up value where allowed"; every reader
      above uses it; in a slot it returns empty and records which reader refused
- [x] Session host creation and agent start in a slot without a workspace token: refuse with a stored,
      single-condition reason (workspace id, reader) that reaches the chat as an error; no secret
      value or length logged
- [x] Recovery: a restart/rebuild/create that delivers a token lets the next chat start
- [x] Rented VM and Instant behaviour unchanged (control tests)
- [x] Docs: own-machine security section names the rule

## Acceptance Criteria

- [x] Real-boot test: slot env from `environment()` → agent boot → no session host or agent
      environment ever holds the start-up value, for create, slot restart with metadata, slot restart
      without metadata, and a session before the token is adopted
- [x] Refusal test: the start fails with the stored reason; then a reprovision delivering a token
      lets the next start succeed (through the real handler)
- [x] Control: rented VM (workspace role) still falls back to the node token where it did before
- [x] Each new guard proven discriminating (deleting it turns its test red)
- [ ] Live on the GCP test machine: create, slot restart, machine-service restart and rebuild start a
      chat with no start-up value in the agent's environment, config or session host (presence check
      only); one forced missing-token case shows the refusal and the recovery

## Notes

- 2026-12-28: `UpdateAfterBootstrap` also rewrote the boot workspace's runtime token and the session-host
  default with the start-up value after the message reporters had copied the kept token; fixed with
  `bootWorkspaceStartupToken` and a guard. Tests: `internal/server/slot_workspace_token_test.go` (real
  `New` + `BootstrapWorkspace`), `internal/acp/session_host_workspace_token_test.go`,
  `internal/config/machine_slot_test.go`.
- Discrimination: helper ignoring `MachineSlot` -> 3 slot tests red; bootstrap guard removed -> 2 red;
  acp refusal removed -> refusal test red. Controls (fresh slot, Instant, rented VM) stay green.
- Approved commands find the workspace runtime first, so with a runtime and no token they return empty
  without reaching the start-up value (no report from that reader).
- Live renewal: `CALLBACK_TOKEN_EXPIRY_MS` (24h) is installation config and the refresh ratio is clamped
  to 0.1-0.9, so the agent's own renewal cannot fire inside a staging window.

## References

- `.claude/rules/06-vm-agent-patterns.md`, `.claude/rules/54-vm-agent-rollout-compatibility.md`,
  `.claude/rules/61-guards-must-cover-every-runtime.md`, `.claude/rules/62-tests-must-observe-the-real-trigger.md`
- PR #3336 (own Linux local SAM tools)
