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
      restart, closes on server stop; live git push still to prove)
- [ ] Resource history: confirm live that the cgroup walk finds rootless container scopes
      (2026-12-28 21:20Z: the bounded walk visits system.slice first and stops after 5000 entries,
      so it could miss scopes under the Docker user's systemd manager. `ResolveCgroupPath` now looks
      under `user.slice/user-*.slice/user@*.service/user.slice/` directly. Covered by
      `TestResolveCgroupPathFindsUserDaemonScopeBehindABusySystemSlice`, which fails without the
      direct lookup. Still to confirm on a live node.)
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

- [ ] Cloud-init change proven on a real Hetzner VM and a real GCP VM through the staging flow
- [ ] Switch-on node: user daemon up, root daemon stopped, metadata rule present; reboot keeps all
      three and an existing workspace starts
- [ ] Node teardown and workspace delete leave nothing behind

### Later slices (tracked here, not in this PR)

- [ ] Slice 2: run the devcontainer CLI as the Docker user (initializeCommand and other host-side
      hooks); list of host hooks in the idea note (posted: note 01MAY46K8MM1X5Z4EBXSCDRC4B)
- [ ] Move samtools onto `internal/netns` after the proxy owner's PR lands
- [x] Backlog note: the switch reads false when settings are unavailable; revisit when the default
      turns on (`tasks/backlog/2026-12-28-rootless-docker-settings-outage-default.md`)

## Acceptance criteria

- [ ] Switch off: nodes provision exactly as today (column NULL, no environment line, root daemon)
- [ ] Switch on, Hetzner and GCP: a real chat in a default workspace, and in a repo whose
      devcontainer uses the docker-in-docker feature with `privileged: true`
- [ ] Functional suite passes on a switch-on node (Compose with build/volume/bind/port/healthcheck,
      buildx, Testcontainers, resource limits)
- [ ] Port forwarding, a preview URL to a Compose service, `expose_port`, local forward, terminal,
      file browsing and git push work through real user actions on a switch-on node
- [ ] Node resource numbers are correct on a switch-on node
- [ ] Sleep, wake and delete leave nothing behind; node teardown works
- [ ] Two workspaces on one node: the crossing between them is measured and written up
- [ ] Containment probes reach the VM on a switch-off node and are stopped on a switch-on node
      (details in the Library only)
- [ ] Metadata rule fails closed: a node that cannot apply or verify it refuses workspaces with the
      reason stored
- [ ] A node recorded rootless that reports another mode gets no new work, with the reason recorded
- [ ] Start time (cold and warm node), cold pull, Compose up and a large build measured switch off
      vs on; network helper chosen from measurements
- [ ] SAM tools proxy live checks from #3329 re-run on a switch-on node
- [ ] Staging video recorded and reviewed (rule 13)

## References

- Idea `01M4ER0YBMJ03NN592BYBY6VSR`; Library `/engineering/unprivileged-dind/`
- `.claude/rules/54-vm-agent-rollout-compatibility.md`, `.claude/rules/74-proxy-signals-must-match-the-condition.md`,
  `.claude/rules/22-infrastructure-merge-gate.md`, `.claude/rules/06-vm-agent-patterns.md`
