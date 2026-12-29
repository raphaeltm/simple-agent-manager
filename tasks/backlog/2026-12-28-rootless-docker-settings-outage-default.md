# Revisit "off during a settings outage" before rootless Docker becomes the default

## Problem

`vmWorkspaces.rootlessDocker` reads as off while admin settings cannot be read
(`unavailableValue: false` in `apps/api/src/services/admin-settings-vm-docker-definitions.ts`).
While the setting is off by default, that is the safe reading: a machine created during an
outage uses the root daemon, which is what every machine used before.

Once the default turns on, the same reading would silently create root-daemon machines during
a settings outage, on an installation that chose the user-owned daemon. Each machine keeps the
mode it was created with (`resolveNewNodeDockerMode()` in
`apps/api/src/services/node-docker-mode.ts`), so the outage would leave root-daemon machines
behind for their whole life.

## Context

Raised by the coordinator of task `01MAXWP019CG3PGNFC01HDQ69E` (rootless Docker on rented VMs,
idea `01M4ER0YBMJ03NN592BYBY6VSR`) on 2026-12-28 as a condition for the prototype.

## Acceptance Criteria

- [ ] Before the default of `vmWorkspaces.rootlessDocker` changes to on, decide what a machine
      created during a settings outage gets: the new default, a refusal to provision, or the
      last value read.
- [ ] The decision is implemented and covered by a test that resolves the setting through the
      real resolver with settings unavailable.
- [ ] The admin settings guide states the outage behaviour.
