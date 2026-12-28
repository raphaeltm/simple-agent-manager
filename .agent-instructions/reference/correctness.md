# Choose verification by what could go wrong

Use this during research, before choosing a design. Work in the existing task or Spec Kit plan. Use the deepest applicable row for the risky part only. Revisit the choice when you discover a writer, an interruptible step, a new failure path or a counterexample.

| When                                                                                                                                                | What to do before coding                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. One local decision or observable result                                                                                                          | State expected behavior, what must stay true and the relevant boundary or failure case in existing acceptance criteria and tests. Stop here for straightforward work. Copy-only edits need just their usual check.                                                                                                          |
| 2. A result depends on history, a lifecycle or interacting rules, and you can enumerate the meaningful orders by hand                               | Add a transition table and derive tests. Include rejected operations.                                                                                                                                                                                                                                                       |
| 3. Correctness rests on interleavings you cannot confidently enumerate, or a plausible race could lose data, authority, progress or scarce capacity | Check a small TLA+ model with TLC **before implementing the affected design**. Examples include competing claims, a late write after cancellation, or a crash between a durable update and notification. A single atomic operation with a clear contract can keep the caller at level 1 or 2. Inspect what makes it atomic. |

**Start from intent.** Read requirements, incidents, callers, persistence and tests. Identify each actor and the authoritative owner of each fact. State what must never happen (safety), what must eventually happen (liveness), and which recovery or scheduling assumptions that needs. Separate current behavior from intent. Resolve conflicting requirements before encoding them. Write down any open question and its consequence.

For example, keep a wake label change at level 1. In `packages/shared/src/types/task.ts`, `wakePhaseLabel` must give a nonempty label for every known step and the pending label for an absent step. Check known, null and undefined inputs with `pnpm --filter @simple-agent-manager/shared exec vitest run tests/unit/wake-phase-labels.test.ts`. Changing how late phase updates are ordered is a different risk.

## Model the decisions

For level 2, give each row an actor, state and event, precondition, next state, durable effects and observable result. Identify illegal transitions and unchanged fields. Split at awaits, transaction boundaries and possible crashes. Try duplicate, delayed, reversed and missing events, interrupted retries and partial success. Name the recovery owner. Use a Mermaid diagram when it clarifies a branch.

For example, isolate one expired warm alarm in `NodeLifecycle.alarm` and `handoffIdleNode` (`apps/api/src/durable-objects/node-lifecycle.ts`). Assume a managed running workspace node with no placement claim. Test the D1 row after each event.

| State and event                     | Guard                                | Result to test                                                 |
| ----------------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| Warm timer fires early              | Before expiry                        | Rearm, keep running                                            |
| Expired timer enters the input gate | Stored state no longer warm          | Return without stopping the node                               |
| Expired and still warm              | Active reservation present at UPDATE | Refuse stop, keep running and retire the stale timer           |
| Expired and still warm              | Empty at UPDATE                      | Change running to stopped, no new reservation can attach there |

Add concurrent starts and the decision depends on both sides' final writes. Escalate to the [executable level 3 example](workspace-admission.md). Do not assume a Durable Object serializes other writers across I/O.

**Another escalation trigger is a wake during restore.** A chat reading its own event can mark a batch delivered mid-handoff. That must neither revoke its live VM wake nor authorize a fresh wake. Cancellation must still win when checked. Compare `acceptConsumedByTarget` in `apps/api/src/durable-objects/task-runner/recovery-authority.ts` with `validateProjectEventWakeRecoveryAuthority` in `packages/project-data/src/do/project-events-wake-delivery.ts`. If changing this protocol, model the D1 attempt and ProjectData batch separately. Interleave read, cancellation and supersession with restore. Replay those orders using the held restore in `apps/api/tests/workers/vm-wake-event-delivery-handoff.test.ts`.

## Check the design at level 3

1. Bound the smallest instance that can exhibit the failure. Keep competing actors, old and new generations, duplicate delivery, retry and crash points where relevant. Collapse payloads to equivalence classes and clocks to before/after expiry. Say what is omitted and why it cannot decide the property in scope.
2. Write `Init`, named actions with guards, primed updates and `UNCHANGED`, then `Next` as their disjunction. An atomic action needs a matching atomic boundary in code. Keep terminal states explicit. Enable deadlock checking. Do not paper over a stuck state with a universal no-op.
3. Put state predicates under `INVARIANT` and temporal obligations under `PROPERTY` in the config. Use `SPECIFICATION` for the spec including fairness. Allow stuttering. Weak fairness requires eventual execution if continuously enabled, strong fairness if enabled infinitely often. Justify each with an actual scheduler or recovery contract. Test what breaks without it. A retry limit alone guarantees neither delivery nor success.
4. [Run TLC](workspace-admission.md) on the exact model and config. Check the initial states and exercise each critical branch. Challenge vacuous success with a positive outcome and a bad transition in a temporary copy that trips the intended property. A syntax error proves nothing about that property.
5. On violation, preserve the trace. Replay actions and values from the initial state through the first bad step or repeating cycle. Identify the first divergence from intent. Correct a faulty design, or explain a modeling error with independent evidence. Rerun the full original obligations and turn feasible traces into regression tests. Never weaken a property, omit a failure or add an assumption to get green. A changed requirement needs its own justification and fresh review.
6. If exploration explodes, split independent protocols, reduce irrelevant data and grow bounds one dimension at a time. Report each bound and remaining gaps. Never prune the race under investigation. A timeout, exhausted memory, parse error, missing tool, partial run, simulation or skipped property leaves the promised exhaustive check **unverified**. Resolve it or report the blocker before relying on that design.

## Connect it to the change

- Prefer one owner, narrow interfaces, types, database constraints and guarded atomic writes. For each property name the enforcing code and a test at the real trigger. Challenge both refusal and success. Drive invalid sequences and verify persisted results through the actual boundary.
- Use table tests for finite transitions, property-based inputs for broad domains, model-based comparisons after each operation, barriers for deterministic races, and injected failures at commit/retry boundaries. Include integration tests where components interact. Reproduce the bad order first where possible, then rerun after fixing it. Existing test, review and staging gates still apply.
- Review independently from the requirement. Try to find a missing writer, impossible atomic step, unrealistic fairness assumption or untested outcome. Check the config actually selects the claimed properties. Inspect execution evidence, rerun disputed checks and compare the final diff with the model, including error paths. Recheck after semantic changes.

For modeled work, keep this compact chain in the task or plan. Update it when the design changes. Point to it from workflow state and the PR's Validation section, including outstanding risks in the final report.

| Intent              | Model                                                              | Implementation                               | Evidence and limits                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Property and source | Transition or spec/config revision, bounds, assumptions, omissions | Owner, guard, atomic boundary, recovery path | Commands actually run, tool version, exit and completion, distinct states, violations and fixes, regression tests and outcomes, remaining questions |

Use `.tmp/` for scratch runs. Before handoff, preserve the reproducible model and config in the task or a linked durable artifact. Keep reusable protocols beside their maintained design with a pointer from the relevant rule or test. Change and rerun them with their implementation or explicitly retire them. Prefer local checks until a stable, inexpensive model justifies targeted CI.

A diagram illustrates selected behavior. A completed run supports only the named properties of that finite model under its assumptions. It gives no unrestricted proof and **does not formally verify the implementation**. Report model and implementation evidence separately.

Further reading includes [Lamport's introduction](https://lamport.org/tla/tla.html), [the tools](https://lamport.org/tla/tools.html), [temporal logic](https://learntla.com/core/temporal-logic.html) and [state space reduction](https://learntla.com/topics/optimization.html).
