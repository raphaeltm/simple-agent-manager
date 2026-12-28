# Make the SAM tools proxy fail closed

## Problem

When the VM agent cannot open a chat's local SAM tools listener, the agent start falls back to
the direct configuration (`acp/session_host_sam_tools.go`, `prepareSamToolsProxy`), so the coding
agent receives the SAM tools token as before the proxy. That keeps chats working during the
rollout, but it is the state the proxy exists to remove.

## Context

Added with the local SAM tools proxy (task `tasks/active/2026-12-28-local-sam-tools-proxy.md`,
idea 01MAXAHEFM7GTP8V7VBYKQZ26A). Each fallback is stored as a node warning ("SAM tools proxy
unavailable", `context.reason` names the one condition, `context.runtime`).

## Acceptance Criteria

- [ ] Staging shows zero fallbacks across the benchmark and the per-slice live proofs (query the stored warnings)
- [ ] The fallback is removed: a listener failure fails the agent start with a clear user-visible error naming the condition
- [ ] The temporary fallback test (`TestSamToolsProxy_TemporarilyFallsBackToDirectConfig_PendingFailClosed`) is replaced by a fail-closed test
