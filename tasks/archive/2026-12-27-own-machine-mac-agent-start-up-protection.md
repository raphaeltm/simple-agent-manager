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
      outlives the hand-off (`handOverSecret` in `internal/machine/accounts_handover.go`; the agent reads
      `CALLBACK_TOKEN_FD` once and closes it, `internal/config/callback_token_fd.go`)
- [x] A test fails against today's launcher and passes with the fix
      (`TestTheSlotSecretReachesTheAgentOutsideItsEnvironment` starts the agent through the Mac
      launcher's own `agentCommand` and fails with the secret put back in its environment there;
      `TestTheStartEnvironmentShowsASecretPassedInIt` is its control)
- [x] Measured on a real Mac (2026-12-28, macOS 27.3.1). Results are on idea `01MATRZ4F0CXJC1EDZR7DK17CX`
      and in the Library under `/pr-evidence/3328/`, not in this repository
- [x] The final head runs once on a real Mac before merge: a chat starts, a SAM tool call works, and the
      slot secret is absent from `ps -E` and the slot files as the chat's user (2026-12-28 13:28Z,
      staging at `f67aa7bd8`; PR #3328 "Staging Verification Evidence")
- [x] Staging: bounded deploy and smoke, plus one own-Linux or rented-VM chat start (the descriptor read in
      `internal/config` and the `childenv` filter are shared with Linux). 2026-12-28 at `f67aa7bd8`: smoke
      12 passed, 1 skipped; a rented GCP VM chat answered through SAM tools; the VM was deleted
- [x] Docs: `security.md` and `reference/vm-agent.md` (`CALLBACK_TOKEN_FD`)

## Scope decided by the measurements (coordinator, 2026-12-28)

- [x] Keep: the launcher hands the slot secret over on a pipe (`agentCommand`, `handOverSecret` in
      `internal/machine/accounts_handover.go`); the agent reads `CALLBACK_TOKEN_FD` once and closes it; `childenv`
      keeps `CALLBACK_TOKEN_FD` from every child. A run with the secret also put in the start environment showed
      this is what keeps it out of the chat's process listings.
- [x] Macs stay refused for MCP token renewal (idea `01MAW0S18AH1DVTBHE8R17RNNT`). `accountLauncher.ShieldsSecret()`
      stays false, a unit test keeps it so, and the server gate keeps refusing `darwin`.
      A future Mac renewal would key on the slot holding only a stand-in token (SAM tools proxy, idea
      `01MAXAHEFM7GTP8V7VBYKQZ26A`), not on a signature.
- [x] Removed after the measurements: re-signing the agent, the per-start signature check and the Mac debugger
      refusal, which had no measured effect within this task's scope.
- [x] `TestAccountsOnARealMac` checks, as the chat's own user, the start environments of every visible process
      (with a liveness check that the agent's own is visible), the service's slot files (each shown to exist first), a search of the places a chat can write
      and the service's folder, and a core after SIGQUIT; that the broker accepts the agent's handed-over secret; and that
      the broker sends no shielded marker for a Mac slot
- [x] Follow-up filed: `tasks/backlog/2026-12-28-own-machine-slot-workspace-token-source.md`

## Notes

- The hand-over does not depend on each chat having a user of its own: a process of the same
  user cannot read it either. A future design with one user per person keeps it.
- Tests-only: descriptor failure modes (closed, empty, oversized, below 3).

## Context

Found by the task-completion validator while closing out PR #3304 (task
`tasks/archive/2026-12-27-agent-process-env-hardening.md`), during task `01MAVV8TK8V0CPJ5QWZQHB9A0N`.
The coordinator decided to correct the docs in that PR and leave the fix to this task, which needs a
Mac for live proof.
