# BYO Phase 0 — deferred review follow-ups (MEDIUM/LOW)

> **Reconciliation 2026-12-26 (own Linux machines, step 1):** machines can now join, so each item was
> settled. **Done:** preferredNodeId across users (`tests/unit/routes/machine-join-to-chat.test.ts`);
> Origin CA (the joining INSERT sets `node_class` and `credential_source` in one write in
> `services/machine-enrollment.ts:claimMachine`, pinned by `machines.test.ts`; refusal is pinned by
> `node-lifecycle-byo.test.ts`). **Closed:** agent-key resolution (a machine only runs its owner's
> chats, so the two users are the same person until node sharing exists; the sharing work must add
> this test); trial zombie test (trials were removed); `compute-usage.ts` (quota and cost read node
> usage, which excludes the class; `compute_usage` only lists which users to total);
> `toNodeResponse` fields (the web app's Stop and name display depend on them and are tested);
> nullable size and location (a joined machine stores a size label and the location `own-machine`).
> **Still open:** only the DO concurrency mutex, which predates machines and does not concern them:
> a person's machine never enters the warm pool.

> **Reconciliation 2026-11-02:** The deployment half of the zombie-test item is covered. #2472 (`1fcbb9239`) moved deployment teardown into `cleanupDeploymentNode`, which now claims only `node_class = 'managed'` nodes (`services/deployment-node-cleanup.ts:32`). It also added a real-SQL test that a `user-owned` node is neither mutated nor deleted (`deployment-environment-lifecycle-vertical.test.ts:516`). `deployment-environment-lifecycle.ts` no longer holds that predicate. Still open: the `trial-expire.ts` zombie test (guard now `:626`) and every other item. Pointer: the agent-key route is now `routes/workspaces/runtime.ts:747`.

> **Reconciliation 2026-10-26:** Every item is still open. Pointer corrections: the agent-key route
> is now `apps/api/src/routes/workspaces/runtime.ts:883` (it still resolves via `workspace.userId`),
> the preferredNodeId query is `durable-objects/task-runner/node-steps.ts:115-117`, and
> `node-selector.ts` and `node-selector-user-scope.test.ts` were deleted by #2030 (`1d21cb8e1`),
> so the "`node-selector.ts` half is already pinned" note no longer holds.

**Date:** 2026-07-23
**Parent:** `tasks/archive/2026-07-23-byo-user-owned-nodes-phase0.md`, PR for branch `sam/build-byo-user-owned-e2d62t`
**Source:** Phase-0 local specialist review (security-auditor, cloudflare-specialist, test-engineer, task-completion-validator).

All CRITICAL/HIGH findings were fixed in the Phase-0 PR. These MEDIUM/LOW items were deferred with
justification (rule 25 permits deferring MEDIUM/LOW). Each protects against a scenario that **cannot
occur until Phase 1 ships node enrollment** (no code path sets `nodeClass='user-owned'` yet), or pins
an invariant the security-auditor confirmed is **already correct** in the current code.

## Deferred items

- [x] **`node-steps.ts` preferredNodeId cross-tenant test** — the `SELECT ... WHERE id=? AND user_id=?`
      preferredNodeId re-validation (security-critique #7). Code is correct (verified by security-auditor);
      the DO step handler can't be instantiated in isolation (see `node-provisioning.test.ts` note) and
      Miniflare segfaults in the current sandbox. Pin via a Miniflare/CI test or a refactor that extracts
      the query. `node-selector.ts` half is already pinned (`node-selector-user-scope.test.ts`).
- [x] **`/workspaces/:id/agent-key` resolution test** — assert the LLM credential resolves via
      `workspace.userId`, never `credentialAttributionUserId` (security-critique #7 third sub-point).
      Code at `routes/workspaces/runtime.ts:658-687` is already correct; add a regression pin.
- [x] **`trial-expire.ts` + `deployment-environment-lifecycle.ts` zombie tests** — the Phase-0 PR added
      `node_class != 'user-owned'` to the **2** teardown-CLAIM queries (`trial-expire.ts` `claimNodeForDeletion`
      → `status='destroying'`; `deployment-environment-lifecycle.ts` → `status='deleting'`). Add two-sweep
      zombie tests mirroring `node-cleanup-user-owned-zombie.test.ts`. The predicates are identical to the
      node-cleanup ones (which ARE tested); a BYO node can't reach these flows until Phase 1.
      NOTE (cloudflare re-review): `trial-expire.ts`'s two downstream `status`-transition queries
      (`'destroying'→'deleted'` finalize, `'destroying'→'error'`) are NOT explicitly guarded but are
      protected transitively — `claimNodeForDeletion` is the ONLY writer of `status='destroying'`, so a
      guarded claim means a BYO node never reaches them. Add redundant explicit guards there for rule-51
      defense-in-depth, or leave the single-writer invariant + this note.
- [x] **rule-45 empirical `markIdle`/`tryClaim` interleaving test** — the Phase-0 `markIdle` race fix
      (D1 fetch moved out of the read→put critical section) is proven correct statically (fully
      synchronous critical section) and re-confirmed by the cloudflare re-review, but no `Promise.all([
    markIdle, tryClaim])` Miniflare interleaving test exists to catch a FUTURE regression (someone
      re-adding an `await` inside the guard). Add one when the Miniflare workers pool is runnable. Subsumed
      by the DO-mutex item below.
- [x] **`compute-usage.ts` nodeClass awareness (Phase 1 audit)** — the older parallel node-hour tracker
      (`startComputeTracking`/`calculateVcpuHoursForPeriod`) has no nodeClass awareness; unreachable until
      Phase 1 enrollment. Include in the Phase-1 enrollment PR's billing audit (rule 44 — enumerate writers).
- [x] **`toNodeResponse` field-surfacing test** — assert `nodeClass`/`transport`/`tunnelName` appear in
      node responses. Cosmetic (fields are set + typecheck); low risk.
- [x] **`NodeResponse.vmSize`/`vmLocation`/`cloudProvider` nullable for user-owned** — deferred to the
      Phase-1 enrollment PR (the point at which a user-owned row with no real vmSize/vmLocation exists).
- [ ] **DO `markIdle`/`tryClaim`/`alarm` concurrency mutex (rule 45)** — the Phase-0 PR fixed the race it
      _introduced_ (moved the D1 fetch out of the read→put critical section, restoring input-gate
      atomicity). The broader pre-existing DO warm-pool concurrency model (a promise-chain mutex à la
      `codex-refresh-lock.ts` across markIdle/tryClaim/markActive/alarm) is a separate, pre-existing
      hardening opportunity — evaluate whether it's worth it.
- [x] **Origin-CA fail-open hardening (Phase 1)** — when enrollment ships, set `nodeClass` (and
      `credentialSource='self-hosted'`) atomically in the row-creation INSERT, and consider a positive
      second signal on origin-CA issuance (e.g. require `providerInstanceId` for `vm-public-dns`). Add a
      test proving a mis-classified row can't obtain the wildcard cert (rule 44 — enumerate every writer).

## Acceptance

- [ ] Each item either has a test/fix or is explicitly closed as Phase-1-scoped in the enrollment PR.
