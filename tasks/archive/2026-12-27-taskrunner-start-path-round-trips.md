# Cut TaskRunner warm fresh-start control-plane overhead

SAM task `01MAV2MJCBVPD85JV5N4A44JZ5`, idea `01MANWR095B9N30AHTHCMB40RW` (part 3).

## Problem

A warm fresh chat start (a running, agent-ready VM node) spends about 13 s in the control plane
before the agent starts; the goal is to bring that back toward 5 s without weakening any guard.
On production D1 every statement costs about 150-175 ms whatever its SQL, so the start path's
cost is its number of round trips waited for in sequence.

## Measurements

### Staging `lifecycle_phase_timings` (14 days to 2026-12-27, success only, ms)

| Phase               | runner_start median | p90   | n   | runner_wake median | p90   |
| ------------------- | ------------------- | ----- | --- | ------------------ | ----- |
| node_selection      | 1756                | 2421  | 120 | 2490               | 4084  |
| workspace_creation  | 3846                | 6040  | 116 | 5460               | 6591  |
| workspace_dispatch  | 1934                | 2737  | 116 | 3078               | 3520  |
| workspace_ready     | 24086               | 40748 | 112 | 5488               | 31719 |
| agent_session       | 4889                | 5634  | 112 | 20788              | 68049 |
| attachment_transfer | 1606                | -     | 9   | -                  | -     |

`workspace_ready` waits for the VM agent's devcontainer and is not control-plane overhead.
The control-plane phases (selection, creation, dispatch, agent session) sum to ~12.4 s.

### Local round trips (Miniflare, real step handlers, `tests/workers/task-runner-start-round-trips.test.ts`)

Serial round trips per phase (every trip waits a simulated 40 ms; concurrent trips count once):

| Phase              | Before | After  |
| ------------------ | ------ | ------ |
| node_selection     | 14     | 11     |
| workspace_creation | 30     | 20     |
| workspace_dispatch | 11     | 10     |
| workspace_ready    | 3      | 3      |
| agent_session      | 35     | 24     |
| **Total**          | **93** | **68** |

At ~150 ms per round trip that is ~3.75 s less on a warm start: about half of the ~8 s the
goal asked for. Both columns ran without a GitHub App, so neither creates the output branch.
The budget test now configures one; creating the branch adds 4 serial trips to
workspace_creation, plus 1 because the ref create waits for the output-branch D1 write
(CodeRabbit review; budget 25, total 73). Shortfall against the ~5 s goal: see Follow-ups.

Biggest single cost before: the task execution-authority check
(`SELECT id FROM tasks WHERE id=? AND project_id=? AND user_id=? AND status IN (...)`) ran 24
times, several times back to back with only reads in between.

## Changes (each with what it depended on and why the new order is safe)

- [x] `holdTaskForProviderLimit`: four sequential reads (task row, project rejection window,
      global rejection window, callback-intent scan) are one statement with three `EXISTS`
      columns. On the common path all four ran anyway; the predicates are unchanged; a LEFT JOIN
      keeps the result row when the task row is absent. Runs at node_selection and agent_session.
- [x] Delegated transition: the `queued -> delegated` UPDATE and its status event are one D1
      batch. The event inserts only if the task is `delegated` with the exact `updated_at` this
      UPDATE stamped, so a lost compare-and-set records no event, as before.
- [x] In-progress transition: the same for `delegated -> in_progress`, keyed on the exact
      `started_at` (the receipt stamp in the same batch already uses this predicate).
- [x] The two placement-explanation writes (task row, workspace row) run concurrently.
      `persistPlacementDiagnostics` updates in-memory diagnostics synchronously before the
      workspace statement reads them.
- [x] After the first-owner claim (`claimWorkspaceAllocationForTask`, unchanged and still
      first), admission-lease release, compute metering and bookkeeping run concurrently. The
      recovery re-entry paths already ran them in either order. `settleAll` awaits every promise
      before rethrowing, so nothing writes after the error path starts (rule 45).
- [x] Inside bookkeeping, session linking runs first-class; the output-branch write waits for
      it, and the remote branch ensure overlaps only its lookups (project repo read) and waits for
      the link before its GitHub write (`writePrecondition`, then `beforeRemoteWrite`). A refused
      link therefore still blocks both writes, as in the sequential order (review finding).
      All three are idempotent on retry.
- [ ] ~~`fetchNodeAgent`: routing read alongside `beforeExternalMutation`~~ REVERTED after
      review: on prompt delivery the hook is not a pure check (`vm-prompt-delivery-adapter.ts`
      `beforeSubmit` marks `session_inbox` submitting), so it must stay after route resolution.
- [x] `runMaybePhased({ calleeGuards: true })` for `create_vm_agent_session` and
      `start_acp_session`: their only mutation is a node-agent request that already runs
      `beforeExternalMutation` immediately before it leaves. The skipped check was the same check
      with only reads between it and the kept one.
- [ ] ~~`markVmAgentContainerActiveWorkStarted(…, beforeMark)`~~ REVERTED with the item above
      (same files, `node-agent.ts` / `vm-agent-container.ts` are back to `main`).
- [x] Agent-session row and runtime contract are one upsert (was an existence read, an insert
      or update, a second guard and a contract update). Both writes sat behind the first guard
      before; they are now one write behind it.
- [x] The callback-generation and MCP-server reads start alongside the first bootstrap write
      (reads, no guard needed); failures surface where the value is awaited.
- [x] Dispatch: the callback-token generation read and the project repository read run
      concurrently.
- [x] Round-trip budget test through the real step handlers, with per-phase serial budgets.
- [x] Outcome tests on real D1 (`tests/workers/task-runner-start-path-ordering.test.ts`): one
      event per transition, lost delegated and in_progress compare-and-sets write no event, a
      refused session link writes no output branch and makes no GitHub call. Each proven red with
      its guard removed.
- [x] `settleAll` extracted (`task-runner/settle-all.ts`) and unit-tested: waits for siblings,
      permanent failure (including a revoked recovery authority) wins.
- [x] Agent-session upsert on real SQLite: retry resets status/error, keeps unnamed
      profile/skill, rewrites the contract (proven red with an unconditional profile write).

## Guards (unchanged)

- Final atomic placement reservation (`reserveWorkspacePlacement`) is still the capacity
  authority (rule 69); nothing moved around it.
- First-owner claim is still in the creating write (rule 66).
- Every recovery-authority check that precedes a mutation still precedes it; removed checks
  were duplicates with only reads between them and the kept check (rules 49, 58).
- No new check-then-act on TaskRunner state: concurrent branches share the one in-memory state
  object and all settle before the step returns (rule 45).

## Shared helpers also on the Instant path (rule 61)

`startSamAwareAgentSession` (agent-session upsert, early reads) and `runMaybePhased` are shared
with `services/instant-session.ts`. Instant passes no `beforeExternalMutation`, so
`calleeGuards` is a no-op there; the upsert and early reads apply to both runtimes. Instant
bootstrap tests pass (`tests/unit/services/instant-session.test.ts`, Workers instant suites).

## Follow-ups noted, not done here

Tracked in `tasks/backlog/2026-12-27-taskrunner-start-path-round-trips-follow-ups.md`:
node_selection's duplicate candidate SELECT, GitHub-app credential reads and token mint behind
the link gate, folding the recovery-authority check into `updateD1ExecutionStep`, and the
reverted `fetchNodeAgent` overlap (needs a pure-check/claim split of the delivery hook).

## Acceptance criteria

- [ ] Staging `runner_start` phase medians drop (before/after from `lifecycle_phase_timings`)
- [ ] `runner_wake` medians do not regress
- [x] Round-trip budget test fails above the stated per-phase budgets
- [x] Existing TaskRunner, bootstrap and Instant tests pass (API unit suite: 4,318 files,
      20,063 passed, 0 failed)
- [ ] PR states each moved step's dependency and why its new order is safe
