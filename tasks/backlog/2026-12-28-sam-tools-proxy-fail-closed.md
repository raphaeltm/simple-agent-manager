# Make the SAM tools proxy fail closed

## Problem

When the VM agent cannot open a chat's local SAM tools listener, the agent starts without SAM
tools (outcome `withheld`). For the other reasons a start cannot be proxied
(`container_namespace_unresolved`, `container_changed_during_open`,
`container_shares_host_network`, `endpoint_not_https`, `proxy_not_configured`) it still falls back
to the direct configuration (`acp/session_host_sam_tools.go`, `decideSamToolsProxy`), so the coding
agent receives the SAM tools token as before the proxy. That keeps chats working during the
rollout, but it is the state the proxy exists to remove.

## Context

Added with the local SAM tools proxy (task `tasks/active/2026-12-28-local-sam-tools-proxy.md`,
idea 01MAXAHEFM7GTP8V7VBYKQZ26A). Each fallback is stored as a node warning ("SAM tools proxy
unavailable", `context.reason` names the one condition, `context.runtime`).

## Acceptance Criteria

- [ ] Staging shows zero fallbacks across the benchmark and the per-slice live proofs (query the stored warnings)
- [ ] The direct fallback is removed for every remaining reason: the start goes ahead without SAM tools (like `listener_failed`), or fails with a clear user-visible error naming the condition
- [ ] A withheld start tells the user, in the chat, that SAM tools are unavailable and why
- [ ] The temporary fallback test (`TestSamToolsProxy_TemporarilyFallsBackToDirectConfig_PendingFailClosed`) is replaced by a fail-closed test
