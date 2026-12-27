# Lightweight workspace setups skip the VM agent build slot

SAM task `01MATTSVH49MN8JZW4S620FNJR` (dispatched by `01MATAG2RFEEWN13N7MRK15F8Y`). Approved by Raphaël.

## Problem

Every workspace setup on a VM node waits for one shared build slot (`acquireBuildSlot`, depth
`WORKSPACE_BUILD_QUEUE_DEPTH`, default 1). Lightweight setups never build a container image, yet
they queue behind full devcontainer builds. Production, 7 days to 2026-12-27: 340 lightweight
setups; 41 waited > 30 s (23 behind a full build); 11 waited > 3 min; p90 65 s; max 855 s.

## Condition, signal, divergence (rule 74)

- **Condition:** this provisioning attempt will build a devcontainer image. (A lightweight setup still runs `devcontainer up`, but on the ready-made default image with no features, so it builds nothing.)
- **Signal:** `!standalone && !runtime.Lightweight && !(no named config && the clone on disk has
no devcontainer config)` (`provisionBuildsDevcontainer`,
  `bootstrap.ClonedRepositoryHasNoDevcontainerConfig`). The third conjunct was added after
  CodeRabbit's review: restarts and rebuilds keep the clone, so the agent can read the same fact
  bootstrap branches on.
  `bootstrap.PrepareWorkspace` forces the fallback image whenever `Lightweight` is set, so a
  lightweight setup never builds; standalone mode never builds either.
- **Divergence:** a full-profile create on a repository with no devcontainer config builds no
  image (bootstrap uses the default image) but still queues. That divergence only over-queues
  (today's behaviour), never under-queues. Decided deliberately: detecting the config needs the
  clone, which runs inside the slotted section, and the case is rare.

## Paths (rule 61)

| Path                                                                                                     | Slot before | Slot after                                                 |
| -------------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------- |
| Create (`handleAsyncWorkspaceCreate` → `startWorkspaceProvision`)                                        | yes         | full only                                                  |
| Restart / rebuild (`workspace_controls.go` → `startWorkspaceProvision`, profile from persisted metadata) | yes         | full only                                                  |
| Snapshot restore/wake (`session_snapshot_restore.go` → `provisionWorkspaceRuntimeWithLifecycleLockHeld`) | no          | no (unchanged); the wake's fresh create is the create path |
| Container recovery (`recoverWorkspaceRuntimeLocked`)                                                     | no          | no (unchanged)                                             |
| Standalone create (`handleStandaloneWorkspaceCreate`)                                                    | no          | no (unchanged)                                             |
| Standalone restart/rebuild                                                                               | yes         | no (builds nothing)                                        |

## Control plane

- `startupBacklog` (ranking, warm-node shortcut, reservation fairness guard) now counts only
  `creating` workspaces whose profile is not `lightweight` (`startupQueueWorkspaceSql`), in both
  the loader and the reservation SQL.
- A lightweight run carries no `maxStartupBacklog` guard (`resolveStartupBacklogGuard`).
- `/ready` reports the effective profile every time, `full` included, and the agent's restart and
  rebuild gate reads the clone's config, so a restarted row is counted the way the agent treats it
  (CodeRabbit review finding; previously an undercount after a `/ready` rewrite to `lightweight`).

## Bound (rule 81)

Lightweight setups have no separate agent-side limit; their concurrency is bounded by placement
admission (declared reservations: about 2 small workspaces on a 2 vCPU / 4 GB node, 6 on 8 GB,
13 on 16 GB). Measured (see checklist): three concurrent clones cost at most ~20% each and finish
~2.5x sooner than serial, so no separate limit was added.

## Checklist

- [x] Gate the slot on `provisionBuildsDevcontainer` in `startWorkspaceProvision`
- [x] Build-started callback fires for every setup, slotted or not
- [x] Control-plane backlog counts only full-profile starts (loader + reservation SQL)
- [x] No backlog guard for lightweight runs
- [x] Go tests through the real create handler: lightweight not blocked, second full waits, lightweight does not consume, build-started fires; discrimination recorded
- [x] API tests: unit SQL test + workers placement-loop tests; discrimination recorded
- [x] Docs: vm-agent reference, durable-objects architecture, admin settings, configuration, env-reference, .env.example, code comments
- [x] Review fix (go-specialist CRITICAL): per-workspace default devcontainer config path, so concurrent setups never read each other's config (`defaultDevcontainerConfigPathFor`, race test proven red without it)
- [x] Review fix (cloudflare LOW): `/ready` re-dispatch sends `lightweight` from `workspaces.workspace_profile` (route test proven red without it)
- [x] CodeRabbit: restart/rebuild of a no-config clone skips the slot; `/ready` reports `full` too (agent + tests)
- [x] CodeRabbit: lightweight warm-shortcut test asserts the claimed node is selected and kept
- [x] CodeRabbit: vm-agent.md qualifies build-started (task-bound only)
- [x] Full quality suite (workspace lint + typecheck, Go vet + `-race`, API unit + placement Workers suites; CI full suite on the PR head)
- [x] Concurrency measurement: local, 2 CPUs, this repo's 1.6 GB clone: serial 51.2 s, three at once 53.5 / 54.6 / 61.3 s (61.3 s wall). Staging, smallest size (GCP `e2-medium`, 2 vCPU / 4 GB): one lightweight setup beside a full build; both reached `running` (lightweight 33 s after build-started, full 42 s with a cached image)
- [x] Staging (`c0dc034`, 2026-12-27): no live nodes before deploy (rule 27), deployed, fresh node heartbeat 06:16:19Z on the required release. Full build-started 06:23:38.7, lightweight created 06:23:38.8 and build-started 06:23:44.9 (6.1 s, same as the full one's 6.3 s), running 06:24:18.0, before the full build finished at 06:24:20.9. Node and workspaces deleted
- [x] Finding filed: the CPU saturation ceiling refuses a lightweight co-tenant while a full build saturates a 2-vCPU node (`tasks/backlog/2026-12-27-cpu-saturation-ceiling-blocks-lightweight-cotenants.md`)
- [x] Note on idea `01MANWR095B9N30AHTHCMB40RW`

## Acceptance criteria

- A lightweight setup on a node whose slot is held by a full build starts without waiting.
- A second full build still waits and gets the slot when the first finishes.
- Lightweight setups never hold the slot.
- `build-started` fires for lightweight setups.
- Staging: lightweight `build_started_at - created/dispatched` is seconds even with a full build running.
