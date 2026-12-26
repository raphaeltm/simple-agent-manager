# Your own Linux machines in a compute pool (step 1 of 4)

Idea: `01KY7M8N1RBC4ZV6ZKSNG878B3`. Prototype: branch `sam/weve-previously-talked-setting-sqd01j`
(not merged). Later steps, separate PRs: 2. "Add a machine" screen and help pages; 3. sleep that
keeps files on the machine, and clean-up; 4. Macs, with user accounts instead of containers.

## Problem

SAM runs agents only on machines it rents (or in Instant containers). A person cannot let their
agents use a computer they already have. The schema, teardown sweeps and billing already know a
`node_class = 'user-owned'` (Phase 0), but nothing creates such a node, no pool can hold one, and
the VM agent assumes it may change its host.

## Decisions (Raphaël)

- A machine is in exactly one pool, enforced by the database. No special precedence.
- A pool that holds only machines and has none able to take the work fails at once with an obvious
  message: no queue, no cloud spend, no fallback to Instant.
- Anyone may add a machine to their own user pool. A project pool needs a project owner or admin.
  Five machines per user (admin setting), plus an admin switch that turns registration off.
- A machine runs only the chats of the person who added it until node sharing exists. An
  installation-wide pool of machines therefore has no use yet and is left out of this step.
- Linux workspaces run in containers. Macs use hidden user accounts (step 4).
- The disk admission threshold stays at 80%. No per-chat disk limit.
- Agents must be able to run containers inside their workspace (policy `4b7b5e40`).

## Research findings

- `apps/api/src/services/placement-authority.ts` rejects a user-owned node that carries a pool;
  `packages/scheduler-core` selects reusable nodes by offering and account, which a machine lacks.
- `services/node-tunnel-provisioning.ts` fences every write on `node_class = 'managed'`.
- `routes/nodes.ts` stop and `services/node-resource-lifecycle.ts` write `status = 'stopped'` for a
  user-owned node. Callbacks are refused for that status, so "Stop" would strand it for good.
- `routes/node-lifecycle.ts` already refuses Origin CA certificates for user-owned nodes, and every
  teardown sweep excludes the class. Node limits and billing exclude it too.
- A callback token lives 24 h; a machine can be off for longer, so it needs its own lasting key.
- Placement refuses a node whose agent is not the required release, so a machine must update itself.
- A machine keeps a fresh-looking heartbeat for minutes after its owner closes the lid.
- `nodes` rows for machines are the pool membership: one row, one set of pool columns.
- `vm-agent` in `standalone` role is already one process for one workspace without a container
  runtime. The prototype runs one such process per workspace, under a supervisor.
- Prototype results: 20 s to join, ~5 s to start a chat, chats survive reboot and agent update.
- Prototype gaps to close here: table named `poc_*`; hardcoded limits; limit was check-then-insert;
  native driver was the Linux default; containers shared the host network; cloud metadata was
  reachable from a container; `Stop` stranded the machine; a mixed pool did not ask a machine
  whether it still answers; no nested containers.

## Checklist

### Control plane

- [x] Migration `0282`: `machine_enrollments` (hashed single-use code, hashed machine key, pool)
- [x] Admin settings: registration on/off, machines per user, join code lifetime
- [x] `/api/machines`: create code, list, `install.sh`, `enroll`, `:nodeId/token`
      (rename and move belong to the step 2 screen, which is their only user)
- [x] Per-user limit enforced inside the claiming write, so two joins cannot both pass
- [x] Tunnel fence accepts user-owned nodes; removing a machine releases tunnel and DNS
      (the cleanup sweep deletes them, not the request)
- [x] "Stop" on a user-owned node is refused with a clear message instead of ending its callbacks
- [x] Authority SQL: a machine is placeable only through its current pool, project and owner
- [x] Selection and runtime decision know machines; clear error for a machines-only pool
- [x] A machine is asked whether it answers before work is placed on it, in every pool shape
- [x] Phase 0 follow-ups that enrollment makes reachable (`2026-07-23-byo-phase0-review-followups.md`)

### Machine service (`vm-agent machine`)

- [x] `install`, `run`, `uninstall`; one supervisor, one agent process per workspace
- [x] The node token and machine key never enter a workspace; the broker allows only its own calls
- [x] Container driver is the default: own network per workspace, nothing published beyond loopback,
      cloud metadata unreachable, host files not mounted
- [x] Containers can be used inside a workspace without giving it root on the machine
- [x] Node.js and the tunnel connector are checked against pinned checksums, images by digest or tag;
      the agent binary comes from the installation over HTTPS and must answer with the expected
      version before it replaces the old one. The machine follows the installation's versions
- [x] No admin rights (`sudo`) in a workspace: root there plus the looser inner Docker container could
      take over the owner's computer. Agents can still run containers
- [x] Workspaces return after a reboot and after an update

### Docs and tests

- [x] Security architecture page (trust boundary, credentials), configuration/admin settings page
- [x] Rules and skills that list callback routes, node classes and API routes (rules 34 and 61)
- [x] Real-SQL tests: single use, expiry, wrong install, limit race, foreign user/project/pool, each
      with an owner control; one vertical test from enrollment to a placed workspace
- [x] Go tests with `-race`: slot lifecycle, broker allow-list, container arguments, update;
      real-Docker test (CI, as root) for isolation, reboot, deletion and what `uninstall` removes

### Left for step 3 (sleep and clean-up)

- Workspaces that SAM lost track of stay on a machine: the orphan and stopped-workspace sweeps skip
  `user-owned` nodes (`apps/api/src/scheduled/node-cleanup/workspace-phases.ts`).
- Old images and old versions of Node.js and the Docker client stay on a machine after an update.
- "Stop workspace" stops its chats but not its containers.

## Acceptance criteria

1. On a fresh Ubuntu machine behind NAT, one command joins it to a pool; it is online in under two
   minutes and no inbound port is open.
2. A chat started in that pool runs on the machine in a container: agent replies, files and Git
   work, a dev server is reachable, `docker run` works inside the workspace.
3. Another user, or another project than the pool's, cannot place work on the machine.
4. A used, expired or foreign join code is refused; the same machine may retry a lost answer.
5. The sixth machine is refused, also when two join at the same moment.
6. From inside a workspace: no node token, no other workspace's files or ports, no cloud metadata.
7. With the machine off, a chat in a machines-only pool fails at once and says why.
8. Reboot: the machine and its running chats come back by themselves.
9. Removing it in SAM deletes tunnel and DNS, stops its chats and leaves sleeping ones free to wake elsewhere; `uninstall` leaves no SAM files, users or containers.
10. Work on the machine shows no cost and does not count against node limits.
11. A late or repeated deletion never takes the files of a workspace that was restarted since, or whose backup has expired (`deletion_test.go`).
12. A stopped workspace can always be restarted on its own machine, also after a reboot or a restart the machine missed (`TestAWorkspaceOnAnOwnMachineCanAlwaysBeRestarted`), keeps its unpushed work and its conversations (`TestSlotRunsTheRealAgent`, `TestAStoppedChatStaysStoppedAfterTheMachineRestarts`). A machine that was removed while it was off does not start its chats again.
