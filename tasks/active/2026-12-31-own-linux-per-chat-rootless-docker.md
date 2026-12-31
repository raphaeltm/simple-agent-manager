# Own Linux machines: one rootless Docker user per chat (off by default)

SAM task 01MB5HAXE4S0750YBC10RDQG7F. Owner-facing goal: on a person's own Linux machine, make it
hard for an agent to escalate privileges outside its container, while letting agents easily use
Docker, Compose, and the repository's dev container. `--privileged` is acceptable **only if it stays
isolated**. Ship off by default; an independent security review (ideally a different model) gates
turning it on; the machine's owner turns it on; never switch it on for a real machine without asking
Raphaël first.

Related work (coordinate, do not fork): rented-VM rootless Docker (`internal/rootlessdocker`,
`vmWorkspaces.rootlessDocker`, PR #3338, task 01MAZ6XP1ND2393HN2B7GKEY84); own-machine local-AI route
(task 01MAYW18NF7ZF7V5STWH8G0PEF, adds `CarriesAIRoute()` to the launcher interface, lands first);
coordinator 01MB59WA74TRBESG6T880T54FA. Security notes and probe results live on idea
`01M4ER0YBMJ03NN592BYBY6VSR` and in the Library (`/engineering/unprivileged-dind/`,
`/experiments/per-chat-rootless/`), never in this public repo.

## Current architecture (verified by reading the code, 2026-12-31)

`packages/vm-agent/internal/machine` runs a root supervisor (`vm-agent machine run`) plus a per-chat
"slot". `containerLauncher` (`container.go`) already isolates each slot strongly, but **on the
machine's own (root) Docker daemon**:

- Workspace container (`sam-ws-<id>`): `--user 1000:1000`, `--cap-drop ALL`, `no-new-privileges`,
  pids-limit, **not** `--privileged`, no host Docker socket, machine binaries mounted read-only.
- Inner Docker (`sam-ws-<id>-docker`): `docker:…-dind-rootless`, `--cap-drop ALL --cap-add
  SETUID/SETGID`, AppArmor `sam-inner-docker` (userns-only) or SELinux `container_userns_t`, sharing
  the workspace's network namespace.
- Cloud metadata blocked per workspace with an unreachable route in the workspace net namespace
  (`nsenter … ip route add unreachable 169.254.0.0/16`).
- `handOver` (`server.go`) forces `lightweight: true`, so the **repository's own dev container never
  runs**; the docker-in-docker devcontainer feature requires `--privileged`, which this model forbids.

Two consequences the owner-facing goal is unhappy with:

1. **The repo dev container is unavailable** (forced lightweight), because the current model forbids
   `--privileged`.
2. **SAM uses the owner's root Docker daemon** — its containers, volumes, networks and images live in
   the owner's Docker and are visible in the owner's `docker ps`.

## Design direction (validated before building)

Give **each chat its own ordinary unprivileged Linux user with its own rootless Docker daemon**. The
chat's workspace container and everything it starts run on that one per-chat daemon under one id
mapping. `--privileged` becomes acceptable because the daemon is unprivileged: container-root maps to
the chat user's subordinate uid range, not the machine's root. The owner's root Docker is never used.
With a safe place for `--privileged`, the repository's dev container can run — the devcontainer CLI
and its `initializeCommand` executed **confined inside the chat's own container**, never on the
machine.

This direction is de-risked by a break-out test suite on throwaway Ubuntu 24.04 (AppArmor) and Fedora
44 (SELinux enforcing) VMs (evidence private; summary below). It is the own-machine analogue of the
rented-VM `internal/rootlessdocker` work, but **per chat** (the rented-VM path uses a single shared
`sam-docker` user; per-chat users are required here so chats cannot reach each other).

## Evidence gathered (private detail in the Library; "probes stopped", not "safe")

On both Ubuntu 24.04 and Fedora 44 (SELinux enforcing), per-chat NESTED shape:

- **Break-out suite: zero escapes.** A privileged container inside the per-chat rootless daemon could
  not read/write the host disk, load a kernel module, write host sysctl, exec as host root, read
  kernel memory/logs, mount debugfs, or set the host clock. A **control** running the same shape on
  the machine's root Docker breaks out and is machine-side confirmed — so the probes discriminate.
- **Cloud metadata blocked** by a per-uid egress DROP (chat uid + its subuid range) to the metadata
  addresses; it does not touch the owner's root Docker or the Docker bridge.
- **A hostile repository's dev container** ran confined inside the chat container (it started —
  proof it ran), including its `initializeCommand`: no metadata, no loopback, host files unreadable,
  host process list hidden, and its writes landed inside the container only. The machine was
  untouched.
- Container-as-uid-1000 bind-mount writes and Testcontainers (defaults) work with SAM-style
  workspace ownership.

Not tested (do not read as "safe"): kernel/runtime 0-days & CVEs, side channels, host DoS, the exact
product launcher wiring, chat-removal cleanup, a chat's reach to the VM agent's own ports/credentials,
and the rented-VM shape. These are covered by code + the staging/real-agent checks below.

## Requirements (from the owner-facing goal)

1. **A repository must not run anything directly on the owner's machine.** Run the devcontainer CLI
   and `initializeCommand` confined (e.g. inside a container of the chat's own daemon with no machine
   loopback, home-folder or process-list access). Test with a hostile repo. If it cannot be confined,
   ship the per-chat Docker part alone and leave dev containers off.
2. **Removing or stopping a chat ends everything of that user:** detached processes, user services,
   cron, files, id ranges. Test through the real removal path.
3. **Chats cannot reach each other's files, sockets, containers or processes.** Also check a chat's
   reach to the VM agent's own local ports and credentials.
4. **Block the cloud metadata address per chat user.**
5. **Off by default, turned on by the machine's owner.** Existing chats/machines without the setting
   behave exactly as today. Dev containers are a **separate** choice from per-chat Docker. The owner
   guide says what a chat's user can still read.
6. **Ubuntu 24.04 and Fedora 44 (SELinux enforcing).** If the machine lacks something, say exactly
   what is missing; never fall back silently to a weaker setup (fail closed).
7. Follow repo migration, rollout and VM-agent rules. Split into several PRs.

## Proposed slices (each its own PR; all land with the switch OFF)

- **Slice A — per-chat Linux user + rootless Docker daemon (foundation).** A new launcher (or mode)
  that provisions a dedicated unprivileged Linux user per chat with a rootless Docker daemon
  (lingering user systemd), and runs the existing workspace + inner-docker launch on that per-chat
  daemon instead of the machine root Docker. Per-uid metadata block. Fail closed when subuid/subgid,
  linger, userns (AppArmor profile / SELinux policy), or rootless prerequisites are missing. Owner
  switch (machine-owned setting), default off; existing machines unchanged. New launcher implements
  the launcher interface including `CarriesAIRoute()` (keep local-AI listener chat-only). Still
  lightweight (no repo dev container yet).
- **Slice B — confined repository dev container (separate switch).** When the dev-container switch is
  on, stop forcing lightweight; run the devcontainer CLI and `initializeCommand` confined inside the
  chat's container on the per-chat daemon. Hostile-repo confinement test. Owner-guide section on what
  the chat user can read. If confinement cannot be shown, this slice does not ship and Slice A stands
  alone.
- **Slice C — removal/cleanup completeness + persistence.** Removing or stopping a chat ends all of
  that user's processes, user services, cron, files and id ranges, through the real removal path.
  Machine reboot / user re-login persistence (linger). Cross-chat and VM-agent-reach probes encoded
  as tests where possible.

(Order and granularity may change as Slice A reveals the real seams. Keep each slice shippable with
the switch off.)

## Acceptance criteria

- [ ] Per-chat unprivileged Linux user + rootless Docker daemon, provisioned and torn down by the
      machine service, behind an owner switch that defaults off; machines without the setting behave
      exactly as today (regression test).
- [ ] The owner's root Docker, containers, volumes, images and files are never used or altered when
      the switch is on (test asserts no `sam.machine`-labelled objects on the owner's root daemon).
- [ ] Cloud metadata is blocked per chat user (uid + subuid range); verified not to affect the
      owner's root Docker or bridge.
- [ ] A chat cannot reach another chat's files, sockets, containers or processes, nor the VM agent's
      own local ports/credentials (tests + real-agent/staging check).
- [ ] Removing or stopping a chat, through the real removal path, leaves no processes, user services,
      cron entries, files, or id ranges of that user.
- [ ] Missing prerequisites (subuid/subgid, linger, userns support, rootless extras) fail closed with
      a specific message; no silent weaker fallback. Covered for both Ubuntu 24.04 and Fedora 44.
- [ ] Dev-container support is a separate switch. When on, the devcontainer CLI and
      `initializeCommand` run confined inside the chat's container; a hostile repo cannot touch the
      machine (test). When off or unconfinable, dev containers do not run and per-chat Docker still
      works.
- [ ] Owner guide documents both switches and what a chat's user can still read.
- [ ] Independent security review (an agent that did not build this, ideally a different model; see
      `profiles_read` "Security Review") given the code and criteria (not conclusions); CRITICAL/HIGH
      fixed before merge.
- [ ] Standard `/do` gates per slice; staging/real-machine verification appropriate to own-machine
      changes; merged with the switch off. Never switched on for a real machine without asking
      Raphaël in the inbox.

## References / rules

- `internal/machine/{container,server,accounts,layout,run,keeping}.go`; `internal/rootlessdocker/`
  (rented-VM analogue); `internal/config/docker_mode.go`.
- Rules: 05 (preflight), 11 (fail fast), 13/30/33 (staging/never-ship-broken), 21 (no rushed merge),
  22 (infra merge gate), 27 (vm-agent staging refresh), 34 (callback auth), 54 (rollout compat),
  61 (guard every runtime), 73 (optional-field overwrite), 78 (snapshot), 08 (architecture research).
- Constitution XI (no hardcoded values): all timeouts/limits/paths configurable; new tunables go in
  the admin settings registry, not Worker vars.
