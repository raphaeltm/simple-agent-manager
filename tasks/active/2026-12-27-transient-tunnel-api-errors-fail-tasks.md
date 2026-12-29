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

## Preflight and implementation plan

Classes: business-logic-change, cross-component-change. The external API contract and provider
error categories stay unchanged. No schema migration, new dependency or configuration is needed.
Constitution alignment: reuse existing retry budgets, exact ownership journal and admission
release; add behavioral coverage at the real callers before implementation.

Flow: TaskRunner alarm → node provisioning step → provisionNode → transport permission probe /
tunnel journal / Cloudflare client → failure finalization → admission lease release → runner
alarm backoff. Direct creation: NodeLifecycle provisioning alarm → background attempt → same
service → existing bounded retry of the same incarnation.

Verification depth: transition table. Existing identity/lease operations and alarm owners are
reused. Review exposed a new destructive exhaustion edge; its final DELETE now repeats exact
incarnation, ownership, no-provider-VM and reservation predicates atomically. The two meaningful
orders are enumerable: supersession/reservation before DELETE refuses it; DELETE first removes
only the proven empty incarnation. No external delete is called by this edge.

Exhaustion/supersession: a replacement runtime/owner/provider identity, active workspace
reservation or live placement claim at the final DELETE refuses deletion. Exact fencing is
repeated in that atomic write; generic paid-node teardown is never called by exhaustion.

| Actor and event                         | Preconditions                                               | Durable effects and result                                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| TaskRunner, transient tunnel failure    | No provider create sent; fresh allocation has absence proof | Release tunnel ownership, record discard intent before deleting node, clear task/node link, release lease, retry same placement on next bounded alarm |
| NodeLifecycle, transient tunnel failure | No attempt sent provider create                             | Keep creating and same incarnation/journal; existing pending intent retries                                                                           |
| Either caller, permanent tunnel error   | 401/403/other 4xx                                           | Fail promptly with original cause; release pre-VM tunnel ownership                                                                                    |
| Either caller, retry exhaustion         | Attempt/age budget reached                                  | Fail with last tunnel cause; clean proven unallocated node and tunnel resources                                                                       |
| Either caller, VM may exist             | Prior create mark or provider identity                      | Never use pre-VM discard; preserve exact allocation reconciliation                                                                                    |
| Delayed tunnel create response          | Create POST may have committed                              | Keep journal's pending-create accounting and exact-name recovery; never blindly repeat POST                                                           |
| Successful retry / next task cycle      | Allocation confirmed                                        | Existing step advance resets TaskRunner retry count; direct intent ends                                                                               |

Implementation checklist:

- [ ] SQL-backed tests drive real TaskRunner alarm and NodeLifecycle provisioning for transient,
      permanent, exhaustion, cleanup and lost-create cases; record pre-fix failures.
- [ ] Add narrow pre-VM tunnel retry evidence without widening provider predicates.
- [ ] Preserve permanent-error cause and clean exhausted proven-unallocated durable attempts.
- [ ] Document schedule, timing limits and post-release observation.
- [ ] Validate related suites, local specialist reviews and real staging VM lifecycle with MP4.

Caller inventory: TaskRunner and direct NodeLifecycle gain retries. Deployment provisioning and
snapshot upload relay keep their existing non-durable compensation policy. Instant containers
and user-owned machines do not create rented-VM Cloudflare tunnels. The existing machine-checked
inventory is `node-provisioning-caller-inventory.test.ts`.

Overlap checked before edits: PR #3338 touches provisioning service and TaskRunner placement;
PR #3311 touches lifecycle HTTP routes. Keep this diff narrow and rebase before pushes.
