# Transient Cloudflare tunnel API errors fail tasks permanently

## Problem

When `provisionNode` hits a transient Cloudflare tunnel API failure (429, 5xx, timeout) that
outlasts the bounded in-request retries, the task fails for good:

- TaskRunner: the error is not a `ProviderError`, so `handleProvisioningAttemptFailure`
  (`apps/api/src/durable-objects/task-runner/node-provisioning-failure.ts`, step 4) throws it with
  `permanent: true`.
- Durable node creation: `provisionNode` marks the node `error` and
  `node-lifecycle-provisioning.ts` finishes the intent as `failed`.

This has been true for explicit `VM_AGENT_TRANSPORT=cloudflare-tunnel` since tunnels shipped
(`tunnel.list`, `tunnel.create`, ...). PR #3318 made tunnels the default and added the permission
probe (`tunnel.permission_probe`), so installations that set nothing now reach this path too,
including the probe for installations whose token lacks the permission. A Cloudflare blip during
VM creation fails the user's task instead of retrying later. No VM is created on that path, so
nothing is paid for, but the user must retry by hand.

## Context

Found by the cloudflare-specialist review of PR #3318 (2026-12-27). Deferred from that PR
because changing the TaskRunner's retry classification is a shared-predicate change
(rules 67, 72) that affects every tunnel operation and provider rate limits, which the TaskRunner
deliberately fails fast on today ("never descend on ... rate_limited").

## Acceptance criteria

- [ ] A transient `CloudflareTunnelApiError` (`transient === true`) raised before any VM exists
      discards the node row, releases the admission lease, and retries later (bounded) rather
      than failing the task permanently
- [ ] The durable path keeps the node `creating` (e.g. `NodeAllocationUncertainError`) and uses
      its existing bounded retry
- [ ] Non-transient tunnel errors (401/403, other 4xx) still fail fast with their message
- [ ] Tests drive both real callers (TaskRunner and NodeLifecycle durable provisioning), with a
      control proving a permanent error still fails fast (rule 72)
- [ ] Retry schedule and worst-case time stated (rule 81)
