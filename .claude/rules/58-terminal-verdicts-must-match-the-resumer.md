---
paths:
  - 'apps/api/**'
  - 'packages/project-data/src/do/reconciliation-dead-target.ts'
---

# A "Work Is Unrecoverable" Verdict Must Read The Same Record The Resumer Reads

## When This Applies

Any code that writes a **terminal verdict about recoverability** — "this runtime is
conclusively gone", "this session is dead", "this job cannot be retried", "this workspace
is unreachable" — while a **separate code path elsewhere can still restore that work**
from a snapshot, checkpoint, replica, backup, or queued replay.

The canonical pair in this repo:

| Role      | Function                                                                         | Signal it reads                 |
| --------- | -------------------------------------------------------------------------------- | ------------------------------- |
| Destroyer | `classifyTaskRuntimeLiveness` (`apps/api/src/services/task-runtime-liveness.ts`) | `workspaces.status`             |
| Resumer   | `loadRecoveryContext` (`apps/api/src/services/session-recovery-context.ts`)      | `session_snapshots.sleeping_at` |

**Find the whole resumer before you mirror it.** The restore path is usually more than one
function, and the one that reads most naturally as "the resumer" is often not the one that
actually authorizes the restore. Here `loadRecoveryContext` merely assembles context; the real
gate is `claimSessionSnapshotRecovery`
(`apps/api/src/services/session-snapshot-recovery-lifecycle.ts`), whose `WHERE` clause adds a
restorable `status`/`degradation` pair and `recovery_attempts < max`. Mirroring only the
first function leaves the destroyer _looser_ than the resumer — the opposite failure to the
original bug, and just as real: work the resumer will never wake is preserved anyway, so the
task hangs until the artifact's TTV expires instead of failing promptly. Enumerate every
predicate on the path from "candidate" to "restored" and mirror the union.

## Why This Rule Exists

On 2026-08-16, 31+ production tasks (`2026-08-06` onward, still firing on `2026-08-17`)
were terminalized as
`"Task runtime is conclusively gone after reconciliation grace (workspace_deleted)."`
while their sessions were asleep, unexpired, and fully restorable for another seven days.

The chain was entirely composed of individually-correct steps:

1. An agent's ACP turn ended normally (`end_turn`). The task stayed `in_progress` /
   `awaiting_followup`.
2. The session-sleep cron slept it after the idle interval — **correct**, and exactly what
   the "aggressively sleep idle sessions" policy asks for. A snapshot was captured;
   `workspaces.status` became `sleeping`; `session_snapshots.sleep_status='sleeping'` with
   an `expires_at` seven days out.
3. Five minutes later `NodeLifecycle` ran
   `UPDATE workspaces SET status='deleted' ... WHERE status IN ('stopped','sleeping')`
   (`apps/api/src/durable-objects/node-lifecycle.ts`) — **rewriting the inconclusive `sleeping` marker into the
   conclusive `deleted` marker.**
4. The classifier read `workspaces.status`, saw `deleted`, and returned
   `conclusive: true`. The stuck-task sweep wrote `failed`.

Every step was locally defensible. The system was still wrong, because **the destroying
side and the restoring side were reading different records.** `loadRecoveryContext` never
reads `workspaces.status` at all — a `deleted` workspace row was, and remains, perfectly
wakeable. Nothing forced the two to agree, and nothing tested them as a pair.

Note that a shared classifier already existed, as `.claude/rules/02` requires. A single
shared classifier is necessary but **not sufficient**: it prevented the _cleanup paths_
from disagreeing with each other, while leaving the classifier free to disagree with the
resumer.

## Class of Bug

**Destroyer/resumer signal divergence.** Two subsystems answer the same question — "is this
work still recoverable?" — from different columns, and a third path (here, a TTL sweep)
mutates the column only one of them reads. The failure is invisible in isolation: the
classifier's logic is correct given its inputs, the resumer's logic is correct given its
inputs, and the TTL sweep is doing its documented job.

Tells:

- A terminal verdict derived from a **status/lifecycle enum** rather than from the artifact
  that actually enables recovery.
- A TTL, GC, or retention sweep whose predicate spans an inconclusive state
  (`WHERE status IN ('stopped','sleeping')`) and collapses it into a terminal one.
- A recovery path whose precondition set is _narrower_ than the destroy path's — i.e. it can
  restore things the destroyer already declared dead.

## Hard Requirements

1. **Derive the terminal verdict from the recovery precondition, not from a status enum.**
   Before writing "unrecoverable", read the same record the resumer requires. If the resumer
   would accept it, the verdict must be **inconclusive**.

2. **Mirror the resumer's predicate explicitly, and say so in a comment naming the
   function.** When the destroyer's predicate is deliberately _stricter_ than the resumer's,
   the extra condition must be justified in that comment (in the canonical fix the only
   addition is an expiry bound; see requirement 3).

3. **Every "preserve" verdict needs a bounded escape** (`.claude/rules/47`). Preserving
   recoverable work must not create an immortal task. Bound it on the artifact's own
   retention (`expires_at`), and treat an **absent or unparseable** bound as _not_
   recoverable so a malformed row cannot pin work open forever. The bound must be
   env-configurable with a `DEFAULT_*` constant.

   **The bound must be measured from a timestamp that no retry or deferral writer can
   re-stamp.** The shared in-flight sleep arm ages from the latest claim or retry stamp,
   so a sleep that kept failing every few minutes stayed "in flight" forever. On
   2026-10-04 that held the 24h runaway-cost ceiling off until a runtime generation was
   35.3 hours old (task `01M3Z4CCZH5N22754V7CVVN9WR`). A cost backstop that defers to a
   preserve verdict needs its own bound on a clock it owns (`TASK_RUN_ABSOLUTE_CEILING_SLEEP_GRACE_MS`
   on runtime-generation age, `stuck-task-ceiling.ts`), and the terminal gate after it
   must not re-defer to the same record (`honorInFlightSleep: false`).

4. **A failed recoverability lookup withholds the terminal verdict.** The destructive action
   is the irreversible one, so an unknown answer must not resolve to "destroy".

5. **Do not add a `*_reason` / `*_cause` column just to tell the causes apart** when an
   existing artifact already discriminates. In the canonical fix, snapshot _presence_ is the
   discriminator: a user-initiated delete destroys the snapshot row
   (`session-snapshot-persistence.ts:deleteSessionSnapshotState`), an idle sleep keeps it.
   Prefer the record that already exists over new schema.

6. **Keep the lookup off the hot path** (`.claude/rules/47`). Probe only for candidates that
   would otherwise be terminalized, so a control loop pays the extra read only when it is
   about to take the destructive action.

7. **Lifecycle finalizers that stop/archive a user-visible session are destroyers too.**
   A shared teardown helper can still be wrong if it centralizes the destructive mutation
   at the wrong altitude. Before a finalizer calls `stopSession`, archives a conversation, or
   otherwise removes a wake path for a non-failed runtime teardown, it must read the same recovery
   artifact the wake path reads. For sleeping conversations that means `session_snapshots`, not the
   old workspace/node row being torn down. Failed/error closures are exempt only when they are
   intentionally recording a failed runtime outcome with `failSession`, rather than archiving a
   recoverable sleep. Exercise the real writer that reaches the finalizer (NodeLifecycle, cron
   cleanup, explicit delete, task-terminal cleanup, etc.), because a direct helper test cannot
   prove production reaches the guard.

## Required Tests

- **The incident, reproduced**: the artifact is recoverable, the status enum says dead →
  assert **inconclusive**. Must FAIL against the pre-fix code; verify that once.
- **The discriminating control**: same status enum, artifact genuinely absent → assert the
  terminal verdict still fires. Without this, a test suite passes equally well if
  terminalization were disabled outright.
- **The bound**: expired artifact → terminal. Absent/unparseable bound → terminal.
- **Scoping predicates against a real SQL engine** (`.claude/rules/28`): cross-tenant and
  cross-resource fixtures, each proven discriminating by deleting the predicate.
- **Every adapter** that feeds the classifier supplies the new signal
  (`.claude/rules/44` — enumerate them; a signal wired into one adapter and not another
  reintroduces the bug on the unwired path).
- **Every lifecycle finalizer caller that can stop/archive a session is enumerated** and the
  main teardown writers are covered through their real production entry points, not only by
  calling the shared finalizer directly.

## The Round Trip: The Resumer Must Accept What The Sleeper Leaves

Instant (cf-container) sessions could not wake from idle sleep for weeks, broken twice over while
every test stayed green (idea `01M3JFFC8R6J1YE0HX0J3PS4TN`):

1. The durable delivery verdict (`resolveVmPromptDeliveryTarget`) refused a sleeping container
   whose node was `unhealthy` — a value both sleep writers and the wake itself
   (`persistRuntimeRecovering`) write onto a perfectly wakeable runtime — and waited for its agent
   session to be `running`, a state only the wake it was blocking could produce.
2. #2019 narrowed the resumer's own precondition (`loadRuntimeRecoveryContext`,
   `persistRuntimeRecovering`) to exclude `sleeping`, the state every sleep writer leaves, while
   its task listed "legitimate sleep/restore behavior remains green" as an acceptance criterion.

The two halves were never run against each other: delivery tests hand-fed a healthy node and a
running agent session, and the container DO tests mocked `loadRuntimeRecoveryContext`.

- **A marker a lifecycle writer puts on a wakeable runtime is not evidence it is gone.** Before a
  verdict reads `health_status`, a `sleeping`/`recovery` status, or any similar mirror, name the
  writer that sets it to mean "gone". If the only writers are the sleep, wake, or recovery paths,
  the verdict must not read it.
- **Fix the marker for every state its writers leave, not only the incident's.** The fix above
  exempted `sleeping` alone. `persistRuntimeRecovering` writes the same `unhealthy` onto a chat that
  never slept, so every message sent while a crashed container recovered was still refused for good
  until 2026-12-29 (`tasks/archive/2026-12-29-instant-recovery-message-delivery.md`).
- **Changing a resumer's precondition requires a round-trip test**: run every real writer that
  leaves the resource asleep, then the real precondition, on one real SQL engine. A test that
  mocks the precondition cannot see it exclude the sleeper's state. See
  `tests/integration/instant-idle-sleep-wake.test.ts` and the sleep-wake cases in
  `tests/workers/instant-runtime-recovery-persistence.test.ts`.
- **Admitting a state to a wake precondition turns every request that reaches it into a wake**
  (`.claude/rules/67`). Enumerate those callers and give the ones that only signal a live runtime
  their own check. Here the stop route's pre-teardown signal woke a slept Instant container only
  for the same request's teardown to destroy it, and the wake raced that teardown into a 500 on
  staging. Every signal-only caller (chat stop and cancel, the workspace page's stop and suspend,
  SAM's `stop_subtask`) and the session-activity probe now share one check,
  `services/sleeping-container-runtime.ts`, and skip a sleeping runtime. A check on the agent
  session's status alone is not enough: the session sleep marks only the session it sleeps, so a
  second session on the same slept node still reads `running`.
- **A wake is finished only when every marker the sleeper wrote is cleared.** The container DO
  restored the runtime and its D1 rows, but only durable delivery cleared ProjectData's `sleeping`
  and the snapshot's `sleeping_at`. An attention answer or `/resume` left them, so
  `prepareSessionSnapshot` discarded every checkpoint the woken agent took and the next sleep
  reused the old snapshot as verified: the work was gone at the following wake. The resumer now
  commits every unguarded wake itself (`services/container-wake-commit.ts`), so no caller can
  forget.

## The Self-Revoking Re-check: The Guarded Work Must Not Falsify Its Own Authority

VM wakes failed at the handoff for weeks after 2026-10-09 (4 of 26), each killing a prompt the
new agent had already started (idea `01M4JMYRY5909JYND1XRXMM9DC`). The TaskRunner re-checks
recovery authority before committing a wake, and for a project-event wake that check requires
the event batch to still be `pending` (`validateProjectEventWakeRecoveryAuthority`). Delivering
that batch is the wake's whole purpose: a backoff retry of the queued wake prompt reached the
replacement runtime before the commit, its acceptance flipped the batch to `delivered`, and the
re-check read the wake's own success as revocation. The release path that was meant to deliver
the prompt (the committed handoff's readiness signal, `signalSessionWakeReady`) was correct; the
delivery target's own admission check (`resolveVmPromptDeliveryTarget`) keyed on the agent session
reading `running`, a mirror that turns true before the commit.

- **List every writer of the state a terminating re-check reads, including the work it guards.**
  If the guarded work's success changes that state, either the re-check must accept the success
  state, or the work must be held until after the final re-check. Hold what you can, and accept
  what you cannot hold. Here durable delivery is held (`isVmWakeHandoffPending` answers
  `not_ready` until the commit). The woken agent can also consume the batch itself: a degraded
  restore starts a fresh turn before the commit, and its reading of the subscription
  (`markBatchObservedForPull`) or its ack is not a delivery anyone can hold. So the runner's
  re-check accepts its own chat having consumed the batch (`acceptConsumedByTarget`), and still
  refuses cancellation, expiry and subscription changes. Review found the pull path only after
  the hold was written; enumerate consumers, not just senders.
- **A commit that publishes readiness must also gate admission.** A post-commit release signal
  schedules the happy path; it does not stop a retry that arrives first. Every consumer's own
  readiness check must consult the committed state, not a mirror written earlier in the flow.
- **Name the refusing check.** Every `SessionRecoveryAuthorityRevokedError` carries `check` and
  logs `session_recovery.authority_revoked` with the snapshot claim. One shared message across
  every throw site is what made this incident take days to attribute.
- **Test the success landing mid-flight.** Hold the guarded work at its midpoint and drive the
  real producer of the success state into the gap
  (`tests/workers/vm-wake-event-delivery-handoff.test.ts`).

## Quick Compliance Check

- [ ] The terminal verdict reads the resumer's own record, not just a status enum
- [ ] No verdict reads a marker that only sleep/wake/recovery writers set
- [ ] A changed resumer precondition has a round-trip test through the real sleep writers
- [ ] Callers that reach a widened wake precondition only to signal have their own non-waking check
- [ ] Every path that wakes the resource leaves every mirror the sleeper wrote awake, not only D1
- [ ] No terminating re-check reads state that the guarded work's own success advances
- [ ] A comment names the resumer function the predicate mirrors
- [ ] Any extra strictness vs. the resumer is justified in that comment
- [ ] Preserve verdicts are bounded by an env-configurable retention; absent bound → terminal
- [ ] A failed recoverability lookup withholds the terminal verdict
- [ ] The probe fires only for otherwise-doomed candidates
- [ ] Incident reproduction + discriminating control both exist, and the reproduction was
      verified to fail pre-fix
- [ ] Session stop/archive finalizers are treated as terminal verdict writers and covered
      through at least the primary real teardown entry points

## References

- Task: `tasks/archive/2026-08-17-fix-slept-session-classified-as-dead.md`
- Task (the round trip): `tasks/archive/2026-09-28-instant-idle-sleep-wake.md`
- Task (retry-renewed bound): `tasks/archive/2026-10-04-task-recovery-liveness-signal-audit.md`
- Task (self-revoking re-check): `tasks/archive/2026-10-10-vm-wake-event-delivery-revokes-handoff.md`
- `.claude/rules/02-quality-gates.md` — "sleep, wake, restore, replacement, probe failure,
  and unknown state are inconclusive"; one shared lifecycle classifier
- `.claude/rules/47-control-loop-io-budget.md` — bounded escape paths, I/O budget
- `.claude/rules/53-scheduled-handler-isolation-and-liveness-signals.md` — a signal that
  cannot answer the question being asked of it
- `.claude/rules/57-write-only-cross-boundary-state.md` — reconcile, don't just report
- `.claude/rules/44-dual-write-migration-enumerate-writers.md` — enumerate every adapter
- `.claude/rules/28-credential-resolution-fallback-tests.md` — SQL predicates need a real
  SQL engine
