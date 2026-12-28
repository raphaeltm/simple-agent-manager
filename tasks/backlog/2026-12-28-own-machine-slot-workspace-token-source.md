# Take a slot's workspace tokens on an own machine only from SAM

Found by the security review of PR #3328 (`tasks/active/2026-12-27-own-machine-mac-agent-start-up-protection.md`).
Details are on idea `01MATRZ4F0CXJC1EDZR7DK17CX`.

## Problem

In a workspace slot on a person's own machine (Linux or Mac), the agent's start-up credential (`CALLBACK_TOKEN`,
the slot secret) is meant only for calls through the machine's broker (`NodeControlPlaneURL`). Several places in
`packages/vm-agent/internal/server` also use `cfg.CallbackToken` as the workspace's callback token when they have
none yet: the initial runtime in `workspace_bootstrap.go`, the resumed runtime there, `callbackTokenForWorkspace`
and the provisioning path in `workspace_provisioning.go`, `eviction.go` and `approved_commands_callbacks.go`. That
is right for an Instant container, where the start-up credential is the workspace's token, but not in a slot.

## Acceptance Criteria

- [ ] In a slot (`NodeControlPlaneURL` differs from `ControlPlaneURL`), no workspace runtime or session host takes
      the start-up credential as the workspace's token; it waits for the token SAM delivers
- [ ] Instant keeps its current behaviour (a control test in standalone mode without a broker)
- [ ] A test removes the workspace's stored metadata, restarts the slot agent, and asserts that no session host
      holds the start-up credential
