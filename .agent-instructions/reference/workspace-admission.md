# Can two starts and a warm timeout spend the same idle capacity?

[Verification depth](correctness.md) reaches level 3 here. A selection can become stale while another start reserves CPU or an expired timer stops the node. We want no overbooking, no stranded reservation and a positive control against rejecting every start. [Rule 69](../../.claude/rules/69-aggregate-capacity-at-final-reservation.md) explains why counting workspaces is insufficient.

## Match actions to actual writes

Read these paths under `apps/api/src/` before reusing the example.

| Action                                         | Implementation boundary                                                                                                                                                                                                                             | What can go wrong                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Both starts already picked the same empty node | `durable-objects/task-runner/workspace-steps.ts` → `createAndProvisionWorkspace` passes the reservation to `services/workspace-placement.ts` → `reserveWorkspacePlacement`                                                                          | Each fits alone. Neither owns capacity yet.                                                                              |
| `Decide(i)`                                    | One conditional INSERT. `buildWorkspaceAdmissionSql` and `workspaceAdmissionEligibilitySql` in `services/workspace-admission-sql.ts` check a running node and add the request to current usage. Success writes a creating row. Refusal writes none. | Reusing an earlier total can spend CPU twice. A refusal goes to `handleWorkspacePlacementRefused`, outside this attempt. |
| `Expire`                                       | `durable-objects/node-lifecycle.ts` → `NodeLifecycle.alarm` → `handoffIdleNode` uses a conditional UPDATE with `NOT EXISTS` over active workspaces.                                                                                                 | An expired timer alone cannot authorize stopping an occupied node.                                                       |

**Scope.** One running, managed workspace node. Two different workspace IDs, each requesting 1,000 or 4,000 mCPU against a fixed 4,000 mCPU budget, and one eligible warm alarm. Each D1 statement takes effect atomically in some order. We abstract creating, running and recovery rows to `active` (see `ACTIVE_WORKSPACE_RESERVATION_STATUSES` in `services/workspace-reservation-usage.ts`). Nothing releases capacity during the race.

Assume valid snapshots, no exclusive request, no live warm claim and no other veto (including memory, disk, permissions, backlog or telemetry). This isolates CPU and node status. Replanning, D1 outages, ambiguous commits, restart, deletion and eventual provisioning require separate reasoning. If a change splits either write, add the intervening states before using this model again.

## Model and configuration

`WithinBudget` checks the sum of active reservations. `NoStranding` rules out a stopped node with active rows. `NoLostFit` disallows refusing a request that still fits on the running node under these assumptions. `Resolved` asks whether both decisions eventually finish, including refusals. It relies on weak fairness of **each** pending decision (a continuously enabled database operation eventually runs). This is a conditional progress check. No fairness is assumed for the alarm. Only the terminal state gets an explicit idle step.

```tla
---- MODULE Admission ----
EXTENDS Naturals
CONSTANT Budget
VARIABLES need, pending, active, running, alarm
vars == <<need, pending, active, running, alarm>>
Starts == {1, 2}
Used == (IF 1 \in active THEN need[1] ELSE 0)
      + (IF 2 \in active THEN need[2] ELSE 0)

Init == /\ need \in [Starts -> {1000, 4000}]
        /\ pending = Starts /\ active = {}
        /\ running = TRUE /\ alarm = TRUE

Decide(i) ==
    /\ i \in pending
    /\ pending' = pending \ {i}
    /\ active' = IF running /\ Used + need[i] <= Budget
                 THEN active \cup {i} ELSE active
    /\ UNCHANGED <<need, running, alarm>>

Expire ==
    /\ alarm
    /\ alarm' = FALSE
    /\ running' = (active # {})
    /\ UNCHANGED <<need, pending, active>>

Done == pending = {} /\ ~alarm /\ UNCHANGED vars
Next == (\E i \in Starts : Decide(i)) \/ Expire \/ Done
Spec == Init /\ [][Next]_vars /\ (\A i \in Starts : WF_vars(Decide(i)))

WithinBudget == Used <= Budget
NoStranding == active # {} => running
NoLostFit == \A i \in (Starts \ (pending \cup active)) :
               ~running \/ Used + need[i] > Budget
Resolved == <>(pending = {})
====
```

```text
CONSTANT Budget = 4000
SPECIFICATION Spec
INVARIANT WithinBudget NoStranding NoLostFit
PROPERTY Resolved
```

## Run from the repository root

Use a fresh scratch directory per experiment. The following commands target SAM's Linux workspace. Check `java -version` first. If absent on Debian 12, install the tested major with `sudo apt-get install -y --no-install-recommends openjdk-17-jre-headless` (refresh apt indexes if necessary). Record the actual runtime. Use [TLA+ tools v1.8.0](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0). Cache the jar locally in ignored scratch space. Skip the download on reuse, **verify the digest every time and stop on failure**.

```sh
mkdir -p .tmp
curl -fsSL https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar -o .tmp/tla2tools-1.8.0.jar
echo '660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8  .tmp/tla2tools-1.8.0.jar' | sha256sum --check
```

The two blocks above are the source. Extract them verbatim or substitute your own matching module and config. Run the final command directly so a pipe cannot hide its exit status.

```sh
mkdir -p .tmp/admission .tmp/broken
sed -n '/^---- MODULE Admission ----$/,/^====$/p' .agent-instructions/reference/workspace-admission.md > .tmp/admission/Admission.tla
sed -n '/^CONSTANT Budget = /,/^PROPERTY Resolved$/p' .agent-instructions/reference/workspace-admission.md > .tmp/admission/Admission.cfg
timeout -k 5s 60s java -Xmx512m -XX:+UseParallelGC -cp .tmp/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -noGenerateSpecTE -metadir .tmp/admission/states -dumpTrace json .tmp/admission/trace.json -config .tmp/admission/Admission.cfg .tmp/admission/Admission.tla
```

This uses breadth-first search, one worker, a 512 MiB Java heap (allow additional native memory and disk) and a 60-second wall limit with a five-second kill grace. Adjust deliberately to the available resources. Require exit 0, explicit successful completion including temporal checks and a drained queue. Inspect the selected properties and reachable states. Exit 124 indicates timeout. Never infer success from a missing trace, a zero queue alone or an earlier run. TLC prints the human trace on violation and writes JSON for tools. Use fresh paths to avoid stale traces. Add `-tool` before the module if a consumer needs tagged output.

For this config a completed run on OpenJDK 17 produced four initial states, 74 generated, 50 distinct, zero queued, depth four, with no error. Counts help spot unexpected changes. They do not prove coverage of production.

## Break one transition in a scratch copy

Replace the live sum with an individual fit check, equivalent here to using the original empty snapshot. Keep the properties and config intact.

```sh
cp .tmp/admission/Admission.cfg .tmp/broken/Admission.cfg
sed '/IF running/s/Used + //' .tmp/admission/Admission.tla > .tmp/broken/Admission.tla
timeout -k 5s 60s java -Xmx512m -XX:+UseParallelGC -cp .tmp/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -noGenerateSpecTE -metadir .tmp/broken/states -dumpTrace json .tmp/broken/trace.json -config .tmp/broken/Admission.cfg .tmp/broken/Admission.tla
```

Expect a nonzero exit **and** a `WithinBudget` counterexample. In the observed run (exit 12), `.tmp/broken/trace.json` recorded the following path. This Mermaid projection omits unchanged alarm and node fields.

```mermaid
flowchart LR
  A["Empty, both pending"] -->|"Decide(1)"| B["1,000 reserved"]
  B -->|"Decide(2)"| C["5,000 reserved, budget 4,000"]
```

The second write must test 1,000 + 4,000 against 4,000. The original action refuses it. Rerun the unmodified command above. Another useful control is to remove just the fairness conjunct from `Spec` in a separate copy. TLC can then stutter forever with a decision pending even after exploring the same 50 states.

## Check the implementation independently

```sh
pnpm --filter @simple-agent-manager/api exec vitest run --config vitest.workers.config.ts tests/workers/workspace-resource-capacity-races.test.ts
```

In that Workers suite, look for these specific cases.

- **WithinBudget and NoLostFit** — the building-node race requires exactly one of two 4,000 mCPU requests to win. The varied reservation case starts at 3,000, races 1,000 against 1,500 and checks the stored total. The aggregate mutation test intercepts the SQL in a fixture and detects overcommit when the predicates are removed.
- **NoStranding** — the stale warm shutdown cases drive a real NodeLifecycle alarm and placement in both orders and concurrently. They assert running with a creating row or stopped with no row.
- **Limits** — these local D1 tests sample related schedules. They do not exhaust the three-way race, establish database fairness or guarantee task completion. For a change to this protocol, replay any newly exposed failing order as an implementation regression and refresh this example.
