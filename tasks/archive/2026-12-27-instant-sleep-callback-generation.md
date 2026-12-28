# Rotate Instant callback generations when a sleep commits

Task: `01MAVV8TK8V0CPJ5QWZQHB9A0N` (coordinator `01MAT689Y04HJPDHQ1PPS3RB9H`). Branch
`sam/retire-instant-chats-node-hb9a0n`.

## Problem

An Instant (cf-container) chat's node and workspace rows get a new `callback_generation` at wake
(`persistRuntimeRecovering`, `durable-objects/vm-agent-container-recovery.ts`). This change also
rotates both rows' generation whenever an Instant runtime is put to sleep, in the D1 write that
commits the sleep, so credentials minted for the runtime that slept stop verifying at once. Detail
lives in idea `01MATRZ4F0CXJC1EDZR7DK17CX`.

Also closes out PR #3304 (task file `tasks/archive/2026-12-27-agent-process-env-hardening.md`):
validate it against the merged code, archive it, and give every leftover a tracked home.

## Research findings

1. **Sleep writers** (rule 44). Rows reach `sleeping` through:
   - `persistRuntimeSleeping` (container idle sleep, `vm-agent-container.ts` `markRuntimeSleeping`),
     followed by `finalizeSessionSnapshotSleeping`, then `stop()`. When the snapshot already reads
     `sleeping` (a wake that never committed itself left the markers: `commitContainerWakeFromSleep`
     swallows failures, and a guarded wake commits only in durable delivery), no grant runs, so
     this row write rotates itself (`retireCredentials`). Found in review.
   - `completeSleepTeardown` (`services/session-sleep-teardown.ts`): scheduled, fallback and
     startup sleeps. Stops the container first, then a D1 batch, then `finalizeSessionSnapshotSleeping`.
   - `scheduled/session-sleep-lifecycle-repair.ts`: `markSessionSnapshotSleeping`, then the row batch.
   - `persistRuntimeSleepingAfterRevokedWake`: compensation after a wake lost authority; the
     snapshot is already sleeping, no grant runs. The aborted wake minted tokens, so it rotates too.
   - `restoreWakeableSleepingInstant` (`services/instant-sleeping-deletion-guard.ts`): returns a
     workspace from a failed deletion's `stopping` to `sleeping`. No runtime ran since the sleep that
     rotated, so it does not rotate.
   - `finishAlreadySleeping`: rows for a snapshot an earlier grant already committed (and rotated).
   - VM-only writers that set a snapshot `sleeping` without a grant, and need no rotation:
     `evictedWorkspaceSnapshotSleepStatement` (`services/workspace-eviction-recovery.ts`, requires the
     workspace to be `evicted`, which every workspace credential sink refuses; the wake runs in a new
     workspace) and `services/retired-vm-sleep-repair.ts` (gated on `runtime = 'vm'`).
2. **Commit point.** All grant paths go through `markSessionSnapshotSleepingWithConfig`
   (`services/session-snapshot-sleep-lifecycle.ts`), which writes `sleeping_at`. Rotation joins that
   statement's batch, guarded on the grant having applied (`sleeping_at` equals this grant's
   timestamp), so a sleep that ends `retry` or `aborted` before the grant rotates nothing. The two
   writers in finding 1 that run with no grant (already-committed idle sleep, revoked wake) rotate
   in their own row write.
3. **Verification.** `verifyCallbackToken` → `assertCallbackCredentialGenerationCurrent`
   (`services/callback-token-generation.ts`) compares for exact equality; a NULL row matches only a
   token without a `cgen` claim. Once rotated, a first-launch (claimless) token is refused. Every sink
   verifies through `verifyCallbackToken` (`tests/unit/services/callback-credential-generation.test.ts`).
   Node routes: `verifyNodeCallbackAuth` (`services/node-callback-auth.ts`); `sleeping` is not a
   terminal node status, so node routes rely on the generation check. MCP:
   `validateActiveWorkspaceMcpToken` compares `callbackGeneration` with the workspace row.
4. **Wake.** `loadRuntimeRecoveryContext` + `persistRuntimeRecovering` rotate again and mint new
   credentials. Live resume (`vm-agent-container-agent-resume.ts`) excludes snapshots with
   `sleeping_at` or a sleep claim, so it never reuses a slept generation.
5. **Runtimes** (rule 61, rule 34). Gate on `nodes.runtime = 'cf-container'` in SQL. VM and
   own-machine rows are not rotated. An unknown runtime is not rotated either: a VM node token has no
   re-delivery path, so rotating it strands the host agent.
6. **Round trips** (rule 60): two statements added to an existing batch; zero new round trips.

## Implementation checklist

- [x] `services/instant-sleep-credential-retirement.ts`: shared statements and SET fragments
- [x] Join into `markSessionSnapshotSleepingWithConfig` batch (receipt and plain paths; the plain
      path runs on `db.$client`, the grant's own handle, so the env-less repair overload rotates too)
- [x] Rotate in `persistRuntimeSleepingAfterRevokedWake`; its failure is now logged
      (`vm_agent_container_revoked_wake_sleep_write_failed`) instead of swallowed
- [x] Rotate in `persistRuntimeSleeping` when the sleep had already committed (`retireCredentials`,
      `markRuntimeSleeping`); logged as `instant_sleep.callback_credentials_retired` with `path`
- [x] Structured log: `instant_sleep.callback_credentials_retired` (both rows) and
      `instant_sleep.callback_credentials_partially_retired` (warn, workspace moved off the
      snapshot's node). Neither rotating is the VM/own-machine case and is not logged; telling a
      cf-container full miss apart would need an extra read, and it can only happen when the
      snapshot's node row is gone. Rotation is in the commit batch, so it cannot fail on its own:
      a failed batch applies neither, and the later commit (retry or roll-forward) rotates.
- [x] Update comments: `callback-token-generation.ts`, `vm-agent-container-recovery.ts` (sleep writers), rule 34 text
- [x] Tests (real SQL, `createSqliteD1`, real RS256 tokens):
      `tests/unit/services/instant-sleep-credential-retirement-real-sql.test.ts` (14 cases: each
      commit entry point refuses first-launch node+workspace tokens; two sleep/wake cycles; a sleep
      that does not commit; duplicate grant; VM, own machine, unknown runtime; moved workspace;
      revoked wake rotate/stopped/VM). Vertical slice in
      `tests/integration/instant-idle-sleep-wake.test.ts` for both real sleep writers, twice, plus
      four container idle-timeout cases: checkpoint still capturing (abort), checkpoint not durable
      (abort), commit fails after teardown began then rolls forward through
      `runSessionSleepLifecycleRepair`, and a wake that never committed. The workers finalization
      contract asserts the rotation on workerd D1.
      MCP tokens: a sleeping workspace already refuses them (`validateActiveWorkspaceMcpToken`
      status check); the existing post-wake MCP case still passes.
- [x] Each guard deleted once (see PR body for the reddened tests)
- [x] Docs: `apps/www/src/content/docs/docs/architecture/security.md` credential generations
- [x] PR #3304 task file: task-completion-validator run against merged d769b9665; staging items
      checked from the #3304 PR evidence; archived. One finding outside this scope (own machines on
      macOS) reported to the coordinator before any change
- [x] #3304 leftovers homed in `tasks/backlog/` (listed under Follow-ups in the archived task file)

## Acceptance criteria

- [x] After an Instant sleep commits, a credential issued before it is refused on node and workspace
      routes (real RS256 tokens through `verifyCallbackToken` on a real SQL engine; the verifier is
      unchanged, so this rests on those tests)
- [x] A sleep that does not commit leaves existing credentials working (real-SQL and integration tests)
- [x] VM and own-machine rows are never rotated (tests; VM control on staging)
- [x] Wake restores a working chat twice in a row (staging)
- [x] Staging: generation changed while asleep (D1, identifiers only), wake works twice, VM chat unaffected

## Live staging proof (staging, build 773105132, 2026-12-27)

Smoke: 12 passed, 1 skipped. Generations are shown as a sha256 prefix only.

| Step                                              | Node generation | Workspace generation |
| ------------------------------------------------- | --------------- | -------------------- |
| Instant chat first reply (wrote `proof-1.txt`)    | NULL            | NULL                 |
| Asleep, automatic idle sleep (committed 16:52:09) | d442b0c6        | d442b0c6             |
| Wake 1 (`proof-1.txt` back, wrote `proof-2.txt`)  | 3c07f55d        | 3c07f55d             |
| Asleep, Sleep session button (committed 16:58:13) | 0eb0735d        | 0eb0735d             |
| Wake 2 (both files back)                          | fe752540        | fe752540             |
| VM control chat, first reply                      | NULL            | c34133c1             |
| VM control chat, after sleep (17:00:22)           | NULL            | c34133c1 (unchanged) |

Each reply sent before a sleep was in the history after the wake, and the inbox tool worked after
each wake. Worker 4xx across every sleep window: two 401s, both 0.5 s after the first (automatic)
sleep committed, both from the retired container's shutdown sequence: the `SessionHost stopped`
info line to the node errors route and a stop-time idle report on the ACP activity route (the
session was already idle and is marked sleeping). No snapshot or message write was refused; the
button sleep and both wakes had none. One info-level lifecycle line per automatic Instant sleep is
therefore no longer recorded. The rows-written-without-a-grant path (13c331e13) is covered by tests
only. Test resources were deleted and staging released.
