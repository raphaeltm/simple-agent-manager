# Update Docker on own Fedora machines

## Problem

Extend the own-machine Docker Update button to Fedora using dnf5, preserving the owner’s
repositories, signature policy, excludes and version locks. Build on the unmerged own-machine
update branch; merge only after its squash merge, with only Fedora commits atop current main.

## Research

- `hostTools` in `internal/machine/host_tools.go` is the package-manager seam. The existing
  `tool_update.go` owns request consumption, systemd isolation, chat admission and restart recovery.
- Docker currently documents Fedora 43, 44 and 45. A real Fedora 43 container has dnf5 5.2.18.0.
- Fedora’s engine packages include moby-engine, docker-cli, moby-filesystem and
  moby-engine-rootless-extras; containerd and runc are separate packages.
- Dnf5 `upgrade --store` downloads before publishing its structured transaction. Replay creates
  stored repositories. Prefer native confirmation with validation before answering it: the same
  process then downloads/installs its resolved transaction, avoiding a solver race.
- Installation accepts Linux generically. Scope here is dnf5 on current Fedora; dnf4 remains
  unsupported and must be documented rather than silently treated as dnf5.
- Package operations run once per owner update; heartbeat reporting uses read-only inventory
  queries. No API, lifecycle, migration or new dependency is required.

## Checklist and acceptance

- [x] Choose apt/dnf5 from installed package ownership and tools, never distribution names.
- [x] Fixed RPM allowlist for Docker CE and Fedora Moby, matched to responding Docker version.
- [x] Reject unfinished transactions and unknown history state without changing packages.
- [x] Parse native English dnf5 plan strictly; refuse outside packages/removal/downgrade/unknown rows.
- [x] Download after validating trial; compare final cached transaction exactly before confirmation.
- [x] Preserve native version locks, excludes, repositories and signature policy; no shell or
      untrusted command arguments. Installation ignores cancellation after confirmation.
- [ ] Recorded real dnf5 fixtures; tests for every refusal, each guard removed once to prove failure.
- [ ] Update Fedora guide and web manual-update text (parent explicitly delegated this text).
- [ ] Draft PR, push updates, local Go/security/constitution/test/completion reviews.
- [ ] Real staging Fedora update with older Docker and open chat, one refusal changing nothing,
      real second factor, annotated Library MP4. Delete the small rented server the same day.
- [ ] Parent merge notification, reapply own commits on main, full CI/CodeRabbit, merge/main CI.

## References

## Implementation notes

- `TestDNF*` passes with the race detector. Real child-process tests prove cancellation kills
  downloads after confirmation but cannot kill confirmed installation; later prompts receive EOF.
- Initial security/Go reviews found default-dnf4 lock bypass, unbounded downloads, missing names
  for forbidden actions, multi-version Latest reporting and unbounded post-install Docker probe.
  All addressed in code; final delta reviews remain pending.
- Real image checks: Fedora 43 uses dnf5 5.2.18.0; Fedora 44 and 45 use dnf5 5.4.6.0.
- Recorded fixtures are sanitized package tables only, with provenance in testdata/dnf5-fixtures.md.
- Draft PR: https://github.com/raphaeltm/simple-agent-manager/pull/3323

- https://docs.docker.com/engine/install/fedora/
- https://dnf5.readthedocs.io/en/latest/commands/upgrade.8.html
- https://dnf5.readthedocs.io/en/latest/commands/replay.8.html
- https://dnf5.readthedocs.io/en/latest/commands/versionlock.8.html
- https://dnf5.readthedocs.io/en/latest/commands/history.8.html
- https://packages.fedoraproject.org/pkgs/moby-engine/
