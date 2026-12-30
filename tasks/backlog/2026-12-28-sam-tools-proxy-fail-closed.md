# Make the SAM tools proxy fail closed

## Problem

When code inside the container could cause the failure, the VM agent starts the agent without SAM
tools (outcome `withheld`): `listener_failed`, `container_namespace_unresolved`,
`container_changed_during_open`. For the reasons only the node operator or the repository's
devcontainer configuration can cause (`container_shares_host_network`, `endpoint_not_https`,
`proxy_not_configured`) it still falls back to the direct configuration
(`acp/session_host_sam_tools.go`, `decideSamToolsProxy`), so the coding agent receives the SAM tools
token as before the proxy. That keeps chats working during the rollout, but it is the state the
proxy exists to remove.

## Context

Added with the local SAM tools proxy (task `tasks/archive/2026-12-28-local-sam-tools-proxy.md`,
idea 01MAXAHEFM7GTP8V7VBYKQZ26A). Each fallback is stored as a node warning ("SAM tools proxy
unavailable", `context.reason` names the one condition, `context.runtime`).

The same listener serves a Codex subscription's sign-in renewal and an own API key at a custom
address (`acp/session_host_ai_route.go`, `prepareAIRoute`). A chat of either kind whose route cannot
be opened starts as before the route and stores "Codex started with the workspace
credential in its sign-in renewal address" or "Agent started with the workspace credential in its
custom AI address" with `outcome` `direct` and one `reason`. (An own key whose address is on another
host, or without a workspace credential, is refused already.) Refusing those starts now could stop
daily work, because the listener has not run in production yet and nothing says how often it fails
to open. SAM AI proxy mode is not part of this: it refuses already.

## Acceptance Criteria

- [ ] Staging shows zero fallbacks across the benchmark and the per-slice live proofs (query the stored warnings)
- [ ] The direct fallback is removed for every remaining reason: the start goes ahead without SAM tools (like `listener_failed`), or fails with a clear user-visible error naming the condition
- [ ] A container that changes mid-chat ends in a listener re-opened in the new namespace, never in refusal: a start already retries once when the same container restarted during the open (`samToolsOpenAttempts`; a container replaced under a new ID is not retried within that start), and the next agent start after a rebuild re-opens by namespace identity; keep both when removing the fallback, or fail-closed breaks chats on rebuild
- [ ] A withheld start tells the user, in the chat, that SAM tools are unavailable and why
- [ ] Own sign-ins: over at least 500 Codex subscription chats started in production on a VM agent with
      this route, spanning at least two weeks, the stored `direct` records other than `switched_off`
      and `runtime_not_covered` are at or near zero (at most 2), and each one is explained. Count the
      chats from `agent_sessions` on managed nodes whose `nodes.agent_version`
      contains this route, by day, and
      read the records within the error log's retention (30 days by default)
- [ ] Then those starts are refused like SAM AI proxy mode (`refuseAIRoute`), with a message that fits
      a subscription or an own key, and `TestAIRoute_OwnSignInsTemporarilyFallBack_PendingFailClosed`,
      `TestAIRoute_HostNetworkOwnSignInsTemporarilyFallBack_PendingFailClosed` and
      `TestAIRoute_FallbackKeepsTheListenerOnlyForSamTools` are replaced by refusal tests. Refuse first
      the reasons SAM tools already withholds on (`listener_failed`, `container_namespace_unresolved`,
      `container_changed_during_open`)
- [ ] The renewal route has a per-chat path segment that is not a SAM credential, and the own-key
      route withholds error bodies that contain the workspace credential
- [ ] The Codex provider settings of a direct own-key start (`generateCodexProxyProviderConfig`) go away with
      that start
- [ ] The temporary fallback test (`TestSamToolsProxy_TemporarilyFallsBackToDirectConfig_PendingFailClosed`) is replaced by a fail-closed test
