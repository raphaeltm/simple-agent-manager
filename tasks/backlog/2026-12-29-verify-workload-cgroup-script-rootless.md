# Workload cgroup check script on user-daemon machines

## Problem

`/usr/local/sbin/sam-verify-workload-cgroup.sh` (cloud-init, `packages/cloud-init/src/template-resources.ts`)
checks that a container sits under `sam-workload.slice` and calls `docker inspect` on root's daemon.
On a machine created with `vmWorkspaces.rootlessDocker` on, workspaces run on the Docker user's
daemon, whose containers sit under `user-<uid>.slice` (the workload memory cap and CPU weight are
copied there by `packages/vm-agent/internal/rootlessdocker/setup.sh`). The script then reports a
failure for a correctly placed container, or cannot reach the daemon.

## Context

Found by the task-completion validator on PR #3338 (2026-12-29). No code calls the script; it is
an operator diagnostic, so nothing is broken for users.

## Acceptance criteria

- [ ] On a user-daemon machine the script uses the Docker user's daemon and checks
      `user-<uid>.slice` for the copied memory cap and CPU weight
- [ ] On a root-daemon machine it behaves as today
- [ ] Tests for both layouts in `packages/cloud-init/tests/`
