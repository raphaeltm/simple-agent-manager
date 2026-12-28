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
      (`TestTheSlotSecretReachesTheAgentOutsideItsEnvironment` starts the agent through the Mac
      launcher's own `agentCommand` and fails with the secret put back in its environment there;
      `TestTheStartEnvironmentShowsASecretPassedInIt` is its control)
- [ ] Verified on a real Mac enrolled in a staging installation: a chat starts, works, and its agent
      reports to the control plane
- [ ] `apps/www/src/content/docs/docs/architecture/security.md` and the `harden_other.go` comment
      describe the Mac protection; the wording is rewritten from what the real-Mac run measures before
      merge (draft wording in place)

## Also in this change (coordinator, 2026-12-28)

- [x] `childenv.HardenProcess` on macOS refuses debuggers (`harden_darwin.go`, `PT_DENY_ATTACH`);
      `harden_other.go` now covers only systems the agent does not start chats on
- [x] `childenv` keeps `CALLBACK_TOKEN_FD` from every child, like the other credential names
- [x] `accountLauncher.ShieldsSecret()` answers per start (see below), so a new Mac slot is recorded shielded and its broker
      sends the marker
- [x] The server gate accepts `darwin` with the broker's marker (`renewalUnavailableReason`);
      an old Mac agent sends no marker and stays refused; unknown operating systems stay refused
- [x] Real-SQL route tests: a Mac renews with the marker, is refused without it; proven
      discriminating against the old gate
- [x] `TestAccountsOnARealMac` (written, not yet run on a Mac) checks, as the chat's own user, that the agent's start environment
      holds no slot secret (with a liveness check that the agent's environment is visible), that a
      debugger cannot attach, that the broker accepts the agent's secret, and that the broker sends
      the shielded marker
- [ ] Live on staging with a real Mac (handed over by task `01MAT3BFM21FS4B225SXBF0AP3`, which
      rents it): a chat works, the attack check above, then renewal and an idle restart with SAM tools
      afterwards
- [x] Docs: `security.md`, `reference/vm-agent.md` (`CALLBACK_TOKEN_FD`), renewal comments

## Security review follow-up (coordinator decision, 2026-12-28)

- [x] The machine's service signs the agent with the hardened runtime at supervisor start, before any slot
      starts, by signing a copy and renaming it into place (`signAgentWithHardenedRuntime`,
      `accounts_signature.go`); a failure is logged and slots still start
- [x] Each slot start asks the launcher about the binary it runs (`ShieldsSecret(ctx, binary)`); on a Mac
      it passes only with the hardened runtime, no entitlements, System Integrity Protection fully on, and the
      binary and every folder above it root's and closed to others (`agentMemoryProtected`); any check that
      fails or cannot be made gives false, and the slot loses the marker for good
- [x] Nothing verifies the agent's bytes after signing: updates compare `machine version`, the installer copies
      the running binary, the reproducible-build check runs in CI on the artifact
- [x] Unit tests per check (flag, entitlements, SIP, ownership), each proven red by removing its guard; the
      slot-start test asserts the binary asked about
- [x] The agent does not read a handed-over credential if it cannot harden itself, and hardens first in `main`
      (`hardenBeforeCredentialHandOver`, test proven red against the logging-only version)
- [x] `TestAccountsOnARealMac`: a task-port memory probe (`task_for_pid`, `task_read_for_pid`, `mach_vm_read`)
      as the chat's user, with root controls (reads the sleeper; finds the secret in the agent as built), and
      switches `SAM_TEST_AGENT_AS_BUILT` and `SAM_TEST_DEVELOPER_TOOLS_OPEN` for the four-way table
- [ ] The four-way table measured on a real Mac and sent to the coordinator; if the signed agent is readable by
      the chat's user in either state, Macs stay refused and the lift is removed from this PR
- [x] Task-completion review fixes: the Mac launcher's command is built by `agentCommand`, which the
      hand-over test drives; the shield check and signing are tested end to end with stand-in `codesign` and
      `csrutil` (each check, and the run check on the signed copy, proven red by removing it); `update` signs a
      new agent on a Mac before it replaces the running one, and does not install one it cannot sign; a
      cancelled start keeps the slot's record; the own-machines guide says SIP must stay on
- [x] Follow-ups filed: `tasks/backlog/2026-12-28-own-machine-slot-workspace-token-source.md`; the downgrade task
      now covers Macs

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
