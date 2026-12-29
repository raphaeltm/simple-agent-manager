# Rootless Docker for workspaces on rented VMs

SAM task `01MAXWP019CG3PGNFC01HDQ69E`, idea `01M4ER0YBMJ03NN592BYBY6VSR`. Raphaël approved the
direction on 2026-12-28. Design, trace and probe evidence live in the idea and the SAM Library
(`/engineering/unprivileged-dind/`), not in this public file.

## Problem

On rented VMs, workspaces run on the node's root Docker daemon. Anything that can drive that
daemon has root on the VM. Own machines already run an unprivileged setup
(`packages/vm-agent/internal/machine/container.go`) and are out of scope, as is Instant.

Goal: run workspaces on a Docker daemon owned by an ordinary VM user, so a container started
through it no longer has root on the VM, while Docker-in-Docker, Compose, builds and
Testcontainers keep working. The mode sits behind one switch that is off by default, chosen per
node when the node is created and recorded on the node.

Slice 1 moves the daemon. It does not yet move the host-side devcontainer CLI hooks, which still
run as root (slice 2). Nothing in docs, PRs or setting text may claim the workspace cannot reach
root on the VM until slice 2 lands.

## Research findings

Control plane:

- Switch: typed admin settings registry (`switchDefinition`, `resolveAdminSetting`), not a Worker
  var. Pattern: `admin-settings-devcontainer-cache-definitions.ts`.
- Per-node record: `provisionNode` (`node-provisioning.ts`) decides the transport only for a new
  incarnation and writes it in the provider-identity claim. The Docker mode follows the same rule:
  a resumed allocation keeps what its VM was booted with.
- Cloud-init path for a boolean: `buildNodeCloudInit` (`node-provisioning-cloud-init.ts`) ->
  `packages/cloud-init` variables/validate/generate/template `Environment=` line -> agent
  `config_load.go`.
- Heartbeat: `health.go` payload -> `NodeHeartbeatSchema` (`packages/shared`) -> heartbeat handler
  in `node-lifecycle.ts`.
- Reusable placement paths that already gate on `isNodeAgentVersionCompatible`: workspace create,
  agent sessions, TaskRunner readiness, node selection, node agent health, warm node claim, node
  steps. A node recorded rootless whose agent reports another mode must be refused on each.
- `nodes.transport` precedent for a recorded per-node choice; migrations end at
  `0285_machine_lock.sql`.

VM agent:

- Every workspace-mode `docker` / `devcontainer` call inherits the agent environment, so
  `DOCKER_HOST` set before `server.New` reaches them all.
- Root setup (`internal/provision`) installs and restarts the root daemon at every start; the
  rootless branch must stop and disable it instead and must not restart user containers on an
  agent restart.
- Paths that reach a container's bridge address from the host break under rootless Docker,
  because the bridge lives in RootlessKit's network namespace: the port proxy, local forward,
  `expose_port`, and the git credential helper's callback into the agent. They need to dial or
  listen inside that namespace.
- Resource history resolves container cgroups from the root daemon's layout; rootless containers
  live under the user manager's cgroup.
- The rootful metadata block uses the `DOCKER-USER` chain, which rootless traffic never crosses;
  rootless needs an owner-matched `OUTPUT` rule, applied and verified at every agent start, failing
  closed.
- Debug package diagnostics assume `docker.service` and `/var/lib/docker`.
- The node log reader reads journald `CONTAINER_NAME`, so the rootless daemon keeps the journald
  log driver.

Spike (GCP Ubuntu 24.04 VMs, 2026-12-28): the host setup script installs and starts the user
daemon and is idempotent (a rerun does not restart the daemon). Findings:

- The user manager must stay in `user-<uid>.slice`. runc, as root inside RootlessKit's user
  namespace, asks the session bus for its `OwnerUID` to choose the user or the system systemd,
  and systemd derives `OwnerUID` from that slice name. With the manager moved into
  `sam-workload.slice`, every container start failed ("Interactive authentication required").
  The workload memory cap and CPU weight are copied onto `user-<uid>.slice` instead.
- On a 1460-MTU host (GCP), pasta copies the host MTU into RootlessKit's namespace while the
  bridge stays at 1500, and HTTPS from every container timed out. MTU choice is measured below.
- After a reboot: the user daemon is back (linger), root's daemon stays off, a container with a
  restart policy comes back; the metadata rule is gone until the agent reapplies it (fail closed).
- Agent resource history already finds rootless container cgroups by walking the cgroup tree.
- The operator-only `sam-verify-workload-cgroup.sh` assumes `sam-workload.slice`; no code calls it.

## Implementation checklist

### Slice 1: switch, record, rootless daemon (this PR)

Control plane

- [x] Admin setting `vmWorkspaces.rootlessDocker` (switch, default false, false when settings are
      unavailable); description says what slice 1 changes and no more
- [x] Migration: nullable `nodes.docker_mode`, `nodes.docker_mode_applied`,
      `nodes.docker_mode_problem` (`ALTER TABLE ADD COLUMN`); NULL means today's root daemon
- [x] `schema.ts` columns
- [x] `provisionNode` resolves the switch for a new incarnation of a managed workspace VM and
      stores the mode in the provider-identity claim; resumed allocations keep the stored mode
- [x] `buildNodeCloudInit` -> cloud-init variable, validation, generation, `Environment=` line
- [x] Heartbeat and ready payloads carry the applied mode and any problem (optional fields, old
      agents stay compatible); handler stores them
- [x] Placement refuses a node whose recorded mode differs from its applied mode or that reports a
      problem, on every reusable placement path, and records the reason
- [x] Tests: switch off/on/unavailable through the real resolver, resumed allocation keeps mode,
      cloud-init rendering, heartbeat storage, divergence refused on each path with controls

VM agent

- [x] Config field from the cloud-init environment line
- [x] `internal/rootlessdocker`: embedded host setup, user/uid lookup, socket path, `DOCKER_HOST`
      before `server.New`, owner-matched metadata rule applied and verified at every start
      (fail closed: provisioning fails, node refuses work, problem reported)
- [x] `internal/provision` rootless branch: no root daemon install/restart, root daemon stopped and
      disabled
- [x] `internal/netns`: dial and listen inside RootlessKit's network namespace with the fd identity
      check before `setns`, thread left locked if switching back fails
- [x] Port proxy, local forward and `expose_port` dial through it in rootless mode
- [x] Git credential callback listener inside the RootlessKit namespace in rootless mode
      (`workspace_network_listener.go`: serves only `GET /git-credential`, follows a daemon
      restart, closes on server stop)
- [x] Live on a switch-on node: git push from a workspace. Earlier runs failed in both modes with
      "Proxy CONNECT aborted", a relay bug on main fixed by #3352; passed in both modes in Staging
      run 3 (Hetzner, 870a3f7ed)
- [x] The user daemon keeps the journald log driver the node log reader needs: `setup.sh` copies
      `/etc/docker/daemon.json` without `cgroup-parent` and `live-restore`
- [x] Live check that the node log view shows a switch-on workspace's container logs (Staging run
      4: the Docker source shows the workspace container's own output, read through `docker logs`;
      the journald `CONTAINER_NAME` path is not shown live)
- [x] Resource history: confirm live that the cgroup walk finds rootless container scopes
      (2026-12-28 21:20Z: the bounded walk visits system.slice first and stops after 5000 entries,
      so it could miss scopes under the Docker user's systemd manager. `ResolveCgroupPath` now looks
      under `user.slice/user-*.slice/user@*.service/user.slice/` directly. Covered by
      `TestResolveCgroupPathFindsUserDaemonScopeBehindABusySystemSlice`, which fails without the
      direct lookup. Confirmed live in Staging run 4: cgroup v2, workspace and session scope, 65
      samples.)
- [x] RootlessKit namespace resolved from its detached namespace file, not `/proc/<pid>/ns/net`
      (found live 2026-12-29, see "Staging run"): opened once without following links, every
      check on the descriptor, entered through the same descriptor (`netns.FromFile`)
- [x] Security review of the resolver alone: compare with the calling thread's namespace
      (`/proc/thread-self`), and open nothing for reading until an `O_PATH` descriptor is shown
      to be a namespace file; re-review found both closed. Root-only resolver tests run in CI
- [x] Re-prove SAM tools, port proxy and the tools-port refusal on a fresh cold switch-on node
      after the resolver fix (staging2, b9a53e13b, 2026-12-29 03:37Z: see "Staging run 2")
- [x] Debug package diagnostics for the user daemon (`debug_package_rootless.go`)
- [x] Heartbeat/ready report the applied mode and problem
- [x] Tests for each of the above (`config/docker_mode_test.go`, `netns/netns_test.go`,
      `netns/netns_linux_test.go`, `provision/provision_rootless_test.go`, `rootlessdocker/host_test.go`,
      `rootlessdocker/network_linux_test.go`, `server/debug_package_rootless_test.go`,
      `server/docker_mode_report_test.go`, `server/workspace_network*_test.go`,
      `server/workspace_network_listener_linux_test.go`, `resourcehistory/collector_test.go`)

Docs

- [x] Admin settings guide, security architecture, self-hosting: what the switch does, what it does
      not yet do (admin-settings.md "Workspace Docker on rented machines" and index row; security.md
      section of the same name. Self-hosting needs nothing: no deploy-time setup, the switch is an admin
      setting)

### Infrastructure (rule 22: merge-blocking)

- [x] Cloud-init change proven on a real Hetzner VM and a real GCP VM through the staging flow
      (GCP: Staging runs 1 and 2; Hetzner: Staging run 3, D1 `docker_mode_applied=rootless`)
- [x] Switch-on node: user daemon up, root daemon stopped, metadata rule present (the agent's report
      on every switch-on node in runs 2, 3 and 4). Reboot waived for this PR by Raphaël (ask
      `01MB10BSC6B41PVX5KJA5ET6YE`): "Merge with the switch off; reboot becomes a condition for
      turning it on"; the check (reboot keeps all three and an existing workspace starts) is in
      the preconditions file (`tasks/backlog/2026-12-29-rootless-docker-default-on-preconditions.md`).
      No product route reboots a node and host access is not allowed, which is why it was asked.
- [x] Node teardown and workspace delete leave nothing behind (node teardown shown in runs 2, 3 and 4;
      workspace delete in Staging run 4: `deletionStatus=confirmed`, which the agent reports only
      after `docker ps -aq` finds no container of the workspace, and no container on the node)
- [x] VM agent restart with the switch on: the Docker user's daemon and the workspace keep running
      and the node still reports rootless (Staging run 2). A running chat resuming after the
      restart is #3351's change; that PR checks it on a switch-on node if it merges after this
      one, and the preconditions file carries it otherwise

### Later slices (tracked here, not in this PR)

- [ ] Slice 2: run the devcontainer CLI as the Docker user (initializeCommand and other host-side
      hooks); list of host hooks in the idea note (posted: note 01MAY46K8MM1X5Z4EBXSCDRC4B)
- [x] Move samtools onto `internal/netns` after the proxy owner's PR lands (`samtools/netns.go`
      `listenInNamespace` calls `netns.Listen`; the old `samtools/netns_linux.go` is gone)
- [x] Network helper: `slirp4netns` (MTU 65520) chosen over `pasta` after the GCP MTU finding in
      the spike. No measured comparison between them; recorded, not tuned (it matters for
      on-by-default, not for merging with the switch off)
- [ ] Deferred: the operator-only `sam-verify-workload-cgroup.sh` assumes the root daemon's
      `sam-workload.slice`; no code calls it
      (`tasks/backlog/2026-12-29-verify-workload-cgroup-script-rootless.md`)
- [x] Backlog note: the switch reads false when settings are unavailable; revisit when the default
      turns on (`tasks/backlog/2026-12-28-rootless-docker-settings-outage-default.md`)
- [x] Backlog task for the preconditions for on-by-default (containment, the metadata block shown
      live, Codex, network helper measurement, reboot if waived, slice 2, the crossing write-up):
      `tasks/backlog/2026-12-29-rootless-docker-default-on-preconditions.md`

## Staging run 2026-12-28/29 (staging2, build 36ff04c23)

What tonight's live run showed: function, cost and parity. It gave no new evidence of the
isolation benefit: the metadata checks read the same with the switch off and on (the root daemon
already blocks them), and the containment probes did not run. Containment was not re-tested on this
build. Those results are a precondition for recommending the switch on by default.

Results (GCP n2d-standard-2 unless noted; switch on vs off):

- Functional suite (docker-in-docker devcontainer): W01-W20 pass in both modes (1:55 on, 2:01
  off). They cover: run, cold pull, build, buildx with the container driver, Compose
  build/healthcheck/named volume/bind mount/published port, inner memory and CPU limits, and
  Testcontainers with Ryuk. W21, a cold pull inside the suite, fails identically in both modes on one layer: a suite
  artefact, not a regression.
- Two workspaces on one node: in both modes the second reaches the first's port, from the
  workspace and from a nested container (same 172.17.0.0/16 bridge). One Docker user per node keeps
  today's behaviour between a node's workspaces.
- Git push fails with "Proxy CONNECT aborted" in both modes: not a regression of this change.
- Relay check, switch on, signed-in owner, redirect followed: the SAM tools port is refused (403),
  a workspace port is served (200). Not run with the switch off.
- Start (submit to task running): cold Hetzner 3m29 and 2m42 on; cold GCP 3m46 on, 4m11 off;
  warm GCP 42-62 s on, 40-41 s off.
- Cold pull of python:3.12, three runs: 26.6/26.9/26.7 s on, 19.3/19.9/18.6 s off (+40%).
  Many-small-files build 76.7 s on, 58.4 s off (+31%). npm on a bind mount 18.6 s on, 15.2 s off.
  buildx container driver 24.6 s on, 22.9 s off. Compose up 10.3 s on, 11.4 s off.
- The Docker user's daemon on these nodes uses the `overlayfs` storage driver (containerd
  snapshotter) with cgroup v2, and RootlessKit's `slirp4netns` network helper (MTU 65520) with the
  `builtin` port driver and `--detach-netns`. The cold-pull and small-files costs point at one of
  these. Not tuned in this PR: it matters for on-by-default, not for merging with the switch off.

Bug found, merge-blocking: on a cold switch-on GCP node the chat started without SAM tools
(`container_namespace_unresolved`: "it is the agent's own"). Two earlier switch-on nodes (GCP and
Hetzner) had SAM tools. Same flags and same process tree on all three. With `--detach-netns`
RootlessKit's child runs in the VM's network namespace, and the containers' namespace exists only as
the file `<runtime dir>/dockerd-rootless/netns` in the child's mount namespace. The resolver read
`/proc/<child>/ns/net`, which shows only the child's main thread. On the two working nodes that
thread was in the detached namespace, which is why they worked; on the third it was the VM's.
Inference, not confirmed in RootlessKit's source: the child enters the detached namespace from Go
goroutines, so this is decided by scheduling at daemon start, once per node. The fix reads only the
namespace file, so it does not depend on that race. `TestNetworkNamespaceOpensTheDetachedNamespaceFile`
covers both layouts, and fails on the old lookup for the cold node's layout with the production
error text.

Not tested on this build: git push (the relay bug fixed by #3352), the owner's local forward, a
preview URL to a Compose service, file browsing; the #3329 SAM tools checks beyond get_instructions
and the port refusal (no SAM token in the agent's configuration, environment or arguments; Codex
as well as Claude Code; suspend/resume and sleep/wake); containment probes; sleep, wake and delete leftovers; the VM agent restart
case (keeps the user daemon and its workspaces running); Hetzner functional rows (the test user has
no Hetzner credential and the admin agent's AI gateway balance is empty); the relay check with the
switch off; node reboot. The terminal row no longer applies (human terminals were removed in #3246).

## Staging run 4 (staging, head 243e88d4c, 2026-12-29 18:52-19:13Z)

Hetzner cx33, a fresh node, the switch on, one project and one default-workspace chat
(claude-code). Every step passed:

- Deploy and smoke (12 passed, 1 skipped); switch on (setting revision 148 to 149).
- D1 `docker_mode` and `docker_mode_applied` both `rootless`, no problem.
- In the workspace `uid_map` is `0 1001 1` / `1 165536 65536`: container root is host uid 1001.
- SAM tools present on the cold node; the agent wrote an untracked file.
- Resource history: one chunk, workspace and session scope, cgroup v2, 65 samples (62 with
  network), no gaps; CPU mean 0.39 core, peak 1.54; memory peak 1.36 GiB; no OOM.
- Node page: Docker Engine 29.10.2 (the pin), 1 container; the Docker log source shows the
  workspace container's output.
- Sleep, then wake on the same node: the file and `git status` survived.
- Workspace delete: `deletionStatus=confirmed`, no container left on the node.
- Node and project delete (200): the node's D1 row removed (written only after the provider
  termination proof), project rows 0.
- Switch off (revision 150), D1 value `false`; `staging` released 19:13Z.

Video: Library `/pr-evidence/3338/`, rendered for the merge head.

Not shown in this run: reboot (waived by Raphaël for this PR), the daemon restart on a new pin
(cannot run today), the VM agent restart (run 2), containment probes, GCP (runs 1 and 2).

Validator after this run: FAIL on the task record only (run 4 not recorded, handoffs for the GCP
default chat, local forward and SAM tools after a wake). Closed by this record and the
preconditions file.

## Staging run 3 (staging, build 870a3f7ed, 2026-12-29 11:06-11:43Z)

Hetzner cx33, docker-in-docker devcontainer, fixture project created and deleted in the run. The
smoke user is superadmin: the switch was read (false) and written back unchanged first.

| Row | Switch off (default) | Switch on |
| --- | -------------------- | --------- |
| Node records the mode | n/a | `docker_mode_applied = rootless`, no problem |
| SAM tools (`get_instructions`) on a cold node | yes | yes |
| Container root on the host | `uid_map 0 0 4294967295` | root maps to uid 1001 |
| No SAM token in the workspace env or config | yes | yes |
| Compose build, volume, healthcheck | healthy 6.8 s, local port 200 | healthy 6.95 s, local port 200 |
| `expose_port` (preview URL) | 200 | 200 |
| Relay asked for the SAM tools port | 403 | 403 |
| git push of a new branch, then delete | pass | pass |
| File browsing (list, view, git status) | not tested | 200, 200, 200 |

Start (submit to running): cold off 4m09, warm off 2m10, cold on 3m25. Cleanup: switch back off
and read back `false` in D1; both nodes deleted (200) and their D1 rows gone; the project gone;
`staging` released 11:43:38Z. Provider-side deletion is shown by the D1 rows only.

Not tested in this run: local forward (shares `dialWorkspace` with `expose_port`, wiring covered by
`TestWorkspaceNetworkCarriesEveryContainerDial`); file browsing with the switch off; Codex;
containment; sleep/wake; node reboot; the resource-history cgroup walk and network history; the
node log view; a default workspace with the switch on; workspace-delete leftovers.

Validator re-run after this run: FAIL on the live items above (cgroup walk, reboot, delete
leftovers, sleep/wake, node log view, default workspace). Coordinator decision: Staging run 4 on
`staging` covers all but the reboot; the reboot goes to Raphaël.

## Staging run 2 (staging2, build b9a53e13b, 2026-12-29 03:28-03:58Z)

GCP n2d-standard-2, project `agent-restart-lab`, fresh nodes only.

- Cold switch-on node (D1 `docker_mode` and `docker_mode_applied` both `rootless`): SAM tools
  started and `get_instructions` answered; container root maps to host uid 1001; a workspace port
  (18080) served through `expose_port` (200); the relay refused this chat's own SAM tools port
  (403 "reserved for the SAM workspace agent and cannot be proxied"). The resolver fix holds on the
  layout that failed before.
- VM agent restart (SIGTERM through the test project's host watcher), switch on: the agent was back
  18 s later, the Docker user's daemon and the workspace container kept running, and the node still
  reported `rootless`. The same restart with the switch off behaved the same way.
- In both modes the chat did not resume after the restart: a prompt queued afterwards was never
  answered, and the task later failed with `task_agent_host_stopped`. Existing behaviour, not caused
  by this change; PR #3351 (`tasks/active/2026-12-28-vm-agent-restart-ends-running-chats.md`) fixes it.
- Cleanup read back in D1: switch off, 0 live nodes, both workspaces deleted.

Still not tested on this build: containment probes; Hetzner functional rows (booked on `staging`
for 06:35Z, the smoke user there has a Hetzner credential); node reboot; sleep, wake and delete
leftovers; the relay check with the switch off; the resource-history cgroup walk on a live node.

## State at 2026-12-29 01:36Z (handoff point)

- PR #3338 head 9f0932168 (also on `sam/take-over-finish-draft-gkey84`): resolver fix, its security
  review fixes, root tests in CI, main merged (mergeable). PR body current.
- Stopped at 85% of the 5-hour usage window. staging2 re-reserved for 02:23-02:33Z; the cold
  switch-on re-proof and the agent-restart case run then. Nothing was deployed or created on
  staging2 in the 01:30Z turn.
- Remaining before merge: that re-proof; the agent-restart case and Hetzner functional rows (or a
  coordinator waiver); task-completion-validator; staging video; mark ready, CodeRabbit request and
  wait; merge with the switch off; watch main CI. Then slice 2.

## Acceptance criteria

- [x] Switch off: nodes provision exactly as today (column NULL, no environment line, root daemon):
      tests, and the switch-off rows of Staging runs 1 and 3
- [ ] Switch on, Hetzner and GCP: a real chat in a default workspace, and in a repo whose
      devcontainer uses the docker-in-docker feature with `privileged: true`. Shown: Hetzner default
      (run 4), Hetzner docker-in-docker (run 3), GCP docker-in-docker (run 1), GCP after the resolver
      fix (run 2). A GCP default-workspace chat is not recorded: preconditions file
- [x] Functional suite passes on a switch-on node (Compose with build/volume/bind/port/healthcheck,
      buildx, Testcontainers, resource limits): W01-W20 on GCP at 36ff04c23 (run 1); Compose,
      `expose_port` and git push on Hetzner at 870a3f7ed (run 3)
- [ ] Port forwarding, a preview URL to a Compose service, `expose_port`, local forward, terminal,
      file browsing and git push work through real user actions on a switch-on node. Shown:
      `expose_port` (preview URL 200; whether it targeted the Compose service is not recorded), file
      browsing and git push (run 3), the relay (runs 1 and 2). Local forward (covered by
      `TestWorkspaceNetworkCarriesEveryContainerDial` only) and a preview URL to a Compose service:
      preconditions file. Terminal no longer
      applies (#3246)
- [x] Node resource numbers are correct on a switch-on node (run 4: 65 samples, CPU, memory and
      network present; the node page's Docker card)
- [x] Sleep, wake and delete leave nothing behind; node teardown works (run 4)
- [ ] Two workspaces on one node: the crossing between them is measured and written up. Measured
      (run 1: the second reaches the first's port from the workspace and from a nested container,
      in both modes); the write-up is in the preconditions file
- [ ] Containment probes reach the VM on a switch-off node and are stopped on a switch-on node
      (details in the Library only). Tracked: preconditions file (first item)
- [x] Metadata rule fails closed: a node that cannot apply or verify it refuses workspaces with the
      reason stored (tests on each placement path and the admission write)
- [x] A node recorded rootless that reports another mode gets no new work, with the reason recorded
      (same tests)
- [ ] Start time (cold and warm node), cold pull, Compose up and a large build measured switch off
      vs on; network helper chosen from measurements. Measured (run 1); the helper choice from a
      measured comparison is in the preconditions file
- [ ] SAM tools proxy live checks from #3329 re-run on a switch-on node. Shown: `get_instructions`
      on cold nodes (runs 2, 3, 4), the tools-port refusal (runs 1, 2, 3), no SAM token in the
      workspace (run 3). Codex and SAM tools after a wake are in the preconditions file
- [x] Staging video recorded and reviewed (rule 13): Library `/pr-evidence/3338/`

## References

- Idea `01M4ER0YBMJ03NN592BYBY6VSR`; Library `/engineering/unprivileged-dind/`
- `.claude/rules/54-vm-agent-rollout-compatibility.md`, `.claude/rules/74-proxy-signals-must-match-the-condition.md`,
  `.claude/rules/22-infrastructure-merge-gate.md`, `.claude/rules/06-vm-agent-patterns.md`
