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

- [x] The impact is first confirmed (or ruled out) on a real Mac, with the result recorded in the idea
      (update `01MAW91P2G` on idea `01MATRZ4F0CXJC1EDZR7DK17CX`, 2026-12-27, macOS 26)
- [x] The launcher hands the agent its start-up secret by a channel that a process of the same user
      cannot read afterwards (a pipe or an inherited file descriptor), not through anything that
      outlives the hand-off (`handOverSecret` in `internal/machine/accounts.go`; the agent reads
      `CALLBACK_TOKEN_FD` once and closes it, `internal/config/callback_token_fd.go`)
- [x] A test fails against today's launcher and passes with the fix
      (`TestTheSlotSecretReachesTheAgentOutsideItsEnvironment` fails with the secret put back in the
      agent's environment; `TestTheStartEnvironmentShowsASecretPassedInIt` is its control)
- [ ] Verified on a real Mac enrolled in a staging installation: a chat starts, works, and its agent
      reports to the control plane
- [x] `apps/www/src/content/docs/docs/architecture/security.md` and the `harden_other.go` comment are
      updated to say the protection now holds on a Mac

## Also in this change (coordinator, 2026-12-28)

- [x] `childenv.HardenProcess` on macOS refuses debuggers (`harden_darwin.go`, `PT_DENY_ATTACH`);
      `harden_other.go` now covers only systems the agent does not start chats on
- [x] `childenv` keeps `CALLBACK_TOKEN_FD` from every child, like the other credential names
- [x] `accountLauncher.ShieldsSecret()` is true, so a new Mac slot is recorded shielded and its broker
      sends the marker
- [x] The server gate accepts `darwin` with the broker's marker (`renewalUnavailableReason`);
      an old Mac agent sends no marker and stays refused; unknown operating systems stay refused
- [x] Real-SQL route tests: a Mac renews with the marker, is refused without it; proven
      discriminating against the old gate
- [x] `TestAccountsOnARealMac` checks, as the chat's own user, that the agent's start environment
      holds no slot secret (with a liveness check that the agent's environment is visible), that a
      debugger cannot attach, that the broker accepts the agent's secret, and that the broker sends
      the shielded marker
- [ ] Live on staging with a real Mac (handed over by task `01MAT3BFM21FS4B225SXBF0AP3`, which
      rents it): a chat works, the attack check above, then renewal and an idle restart with SAM tools
      afterwards
- [x] Docs: `security.md`, `reference/vm-agent.md` (`CALLBACK_TOKEN_FD`), renewal comments

## Notes

- The hand-over does not depend on each chat having a user of its own: a process of the same
  user cannot read it either. A future design with one user per person keeps it.
- Tests-only: refusal without the marker on a Mac, unknown OS refusal, descriptor failure modes
  (closed, empty, oversized, below 3).

## Context

Found by the task-completion validator while closing out PR #3304 (task
`tasks/archive/2026-12-27-agent-process-env-hardening.md`), during task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.
The coordinator decided to correct the docs in that PR and leave the fix to this task, which needs a
Mac for live proof.
