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

- [x] A transient `CloudflareTunnelApiError` (`transient === true`) raised before any VM exists
      discards the node row, releases the admission lease, and retries later (bounded) rather
      than failing the task permanently
- [x] The durable path keeps the node `creating` (e.g. `NodeAllocationUncertainError`) and uses
      its existing bounded retry
- [x] Non-transient tunnel errors (401/403, other 4xx) still fail fast with their message
- [x] Tests drive both real callers (TaskRunner and NodeLifecycle durable provisioning), with a
      control proving a permanent error still fails fast (rule 72)
- [x] Retry schedule and worst-case time stated (rule 81; PR #3373)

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

- [x] SQL-backed tests drive real TaskRunner alarm and NodeLifecycle provisioning for transient,
      permanent, exhaustion, cleanup and lost-create cases; record pre-fix failures.
- [x] Add narrow pre-VM tunnel retry evidence without widening provider predicates.
- [x] Preserve permanent-error cause and clean exhausted proven-unallocated durable attempts.
- [x] Document schedule, timing limits and post-release observation.
- [x] Validate related suites and local specialist reviews.

At candidate archiving, remaining gates were local suite completion, real staging VM lifecycle
with annotated MP4, ready-PR CI and review reconciliation. Their latest results are recorded in
PR #3373; archive is the `/do` candidate-complete step, not a claim those gates already passed.

Caller inventory: TaskRunner and direct NodeLifecycle gain retries. Deployment provisioning and
snapshot upload relay keep their existing non-durable compensation policy. Instant containers
and user-owned machines do not create rented-VM Cloudflare tunnels. The existing machine-checked
inventory is `node-provisioning-caller-inventory.test.ts`.

Overlap checked before edits: PR #3338 touches provisioning service and TaskRunner placement;
PR #3311 touches lifecycle HTTP routes. Keep this diff narrow and rebase before pushes.

## Implementation and evidence

`NodeTunnelSetupRetryableError` carries the original Cloudflare cause only after positive
pre-VM proof. TaskRunner opts in through its persisted discard callback; deployment's existing
provider-error rethrow flag does not opt in. The durable intent persists its pre-VM tunnel
failure marker, resumes the same creating incarnation, and uses an exact atomic deletion on
exhaustion. The deletion repeats node ID, owner, incarnation, provider absence, runtime, class,
role, lifecycle, workspace reservation, deployment reference and placement-claim predicates.
It never calls provider deletion. Existing exact-name tunnel adoption and the durable cleanup
journal retain ownership across lost create responses and API unavailability.

Regression evidence: pre-fix caller tests had 9 failures and 4 passing permanent/provider
controls (13 collected). Expanded caller tests cover request timeouts, 429/503/no-response,
10/20/40-second alarms, lease liveness/release, cause-preserving exhaustion, success reset,
same-incarnation restart, pre-claim default permission-probe recovery/exhaustion/permanent
controls, lost-create adoption without a second POST, the default 30-attempt /
15-minute bound, direct task/workspace exhaustion and metering, isolated refusal predicates,
unrelated-node isolation and a replacement arriving at the final SQL deletion barrier.
The harness substitutes DO transport/storage and external provider/credential/JWT/cloud-init
boundaries; both real orchestration classes, provisioning service, Cloudflare client, journal
and SQLite mutations execute. Existing Workerd direct-provisioning tests apply real migrations.

Both local reviewers returned ADDRESSED/PASS after fixing replacement-VM cleanup, deployment
scope, error-text heuristics and missing direct-workspace/refusal coverage. Task-completion
checks A/B/C/E/F passed; D is not applicable (no UI inputs). No new schema, config or dependency.

The full API run passed 20,728 tests with eight skipped and two inventory failures. Those
inventories were corrected for the extracted task-failure reporter and the new placeholder
deletion; both complete inventory files then passed 22/22. The new exemption permits only SQL
deletion of nodes and keeps rejecting workspace deletion and other teardown primitives. The
full web rerun passed 6,239/6,239 after four earlier web failures; no web code was changed.

## Retry timing and release follow-up

TaskRunner defaults: 4 total attempts, 10 + 20 + 40 = 70 seconds backoff. Persistent fast
idempotent 503: 4 × 0.75 + 70 = 73 seconds plus successful preceding calls and cleanup/storage
overhead. Complete default permission-probe outage with request timeouts: 4 × 90.75 + 70 =
433 seconds (7m13s). A deliberately conservative fresh-node late-failure envelope includes
7 idempotent operations, 3 non-retried POSTs and 6 inline cleanup calls per attempt:
4 × (7 × 90.75 + 3 × 30 + 6 × 10) + 70 = 3,211 seconds (53m31s).
Durable defaults: one intent, 30-second cadence, 30 attempts / 15-minute age bound;
the fast-error clock test exhausts at 900,000 ms. A last attempt's existing 80-second deadline
plus 30-second detection allowance gives a conservative 16m50s to terminal reporting.
These bounds exclude storage failures and delayed alarm delivery. A successful retry enters
the unchanged VM/workspace startup budgets; no unconditional whole-task wall-clock SLA is
claimed. Remote cleanup retains journal identity and capped backoff until Cloudflare recovers.

The failure path is simulated at the Cloudflare HTTP boundary; no production failure count is
known, and no staging Cloudflare token is broken or rotated. The reserved staging verification
will exercise normal real creation, heartbeat, workspace access and deletion. Evidence and
final results live in PR #3373. Merging does not release production: Raphaël approves releases,
and agents never run Deploy Production. After that release, check for no new failed tasks
whose cause is a transient tunnel API failure before a VM existed.

## Review correction: preserve normal workspace deletion

An incremental review found that terminal direct-workspace exhaustion removed its unallocated
node without preserving the canonical runtime-absence receipt. A real authenticated workspace
POST followed by simulated Cloudflare token failures and ordinary workspace DELETE reproduced
the problem: DELETE returned `202 runtime_deletion_unconfirmed` rather than confirming removal.

The exhaustion cleanup now records `workspace_never_started` and deletes the eligible node in
one D1 transaction. The receipt repeats the exact node eligibility predicates and binds the
original workspace ID, owner, project, chat, creation time, null assignment/generation and absent
dispatch. It accepts either this episode's exact failure or an already-stopping workspace,
so an explicit DELETE racing exhaustion can complete. Existing deletion consumers and provider
termination guards remain unchanged. A missing node by itself never establishes absence.

Regression coverage drives the real Worker route, durable alarms, migrated D1 and ordinary
authenticated DELETE in both orders: deletion before exhaustion and after exhaustion. Separate
SQLite caller controls cover each workspace identity fence, replacement-node arrival before
the atomic batch, and transaction rollback/replay when node deletion fails. The pre-correction
Worker regression failed on the actual pending-deletion response; both orders pass with the
receipt. This is a narrow correction to terminal cleanup, with no change to retry policy.
Final affected validation passed 214/214 tests across 13 unit files (49 caller cases) and
70/70 Workerd direct-provisioning tests, plus API type checking and lint. Both incremental
Cloudflare and test reviews passed. The new bounded-attempt fixture resets the production
default between cases; its initial leaked override was corrected before the final full run.
