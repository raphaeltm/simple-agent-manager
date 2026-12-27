# Give the agent on a person's own Mac the start-up protection it has on Linux

## Problem

The VM agent's start-up protection (`childenv.HardenProcess`, called from `protectControlPlaneCredentials`
in `packages/vm-agent/main_credentials.go` and from `slot-init`) is Linux-only today: on macOS it is a
no-op (`internal/childenv/harden_other.go`). On a person's own Mac the launcher
(`accountLauncher.Start`, `internal/machine/accounts.go`) starts each workspace's agent as that
workspace's user, so the Linux protection does not apply there.

The impact has been reasoned from the code only and is untested on a Mac. Confirm it on a real Mac
before changing anything (`.claude/rules/39-debug-before-redesign.md`). The detail is in idea
`01MATRZ4F0CXJC1EDZR7DK17CX`, not in this repository.

## What "fixed" means

A documentation change does not close this task.

- [ ] The impact is first confirmed (or ruled out) on a real Mac, with the result recorded in the idea
- [ ] The launcher hands the agent its start-up secret by a channel that a process of the same user
      cannot read afterwards (a pipe or an inherited file descriptor), not through anything that
      outlives the hand-off
- [ ] A test fails against today's launcher and passes with the fix
- [ ] Verified on a real Mac enrolled in a staging installation: a chat starts, works, and its agent
      reports to the control plane
- [ ] `apps/www/src/content/docs/docs/architecture/security.md` and the `harden_other.go` comment are
      updated to say the protection now holds on a Mac

## Context

Found by the task-completion validator while closing out PR #3304 (task
`tasks/archive/2026-12-27-agent-process-env-hardening.md`), during task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.
The coordinator decided to correct the docs in that PR and leave the fix to this task, which needs a
Mac for live proof.
