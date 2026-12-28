# Bring chats on an own Mac back after its agent restarts, like on Linux

## Problem

When the VM agent restarts, chats on rented VMs and own Linux machines come back through the full
restore path (`packages/vm-agent/internal/server/session_restart_resume.go`):

- a fresh start in the same workspace when the conversation cannot be reopened;
- SAM is told of a turn the restart cut off, and continues it;
- a chat that was given up is started again by its next prompt.

An own Mac keeps the earlier behaviour. Each attempt only reopens the conversation, and SAM hears
nothing. The switch is `fullRestartRecovery` in
`packages/vm-agent/internal/server/session_restart_platform.go`, which is off when `GOOS` is `darwin`.

## Context

Found while doing task `2026-12-28-vm-agent-restart-ends-running-chats.md` (PR for branch
`sam/vm-agent-restart-rented-4jmz8h`). The restore is proven live on staging VMs (and, as planned before
merge, on a GCP own Linux machine). No Mac was free to prove it on without displacing the SAM tools proxy work for own Macs, so
Macs kept the behaviour they already had.

## Acceptance Criteria

- [ ] On an own Mac, restart the slot agent under a running Claude chat and a running Codex chat. Each
      chat comes back in its conversation, and SAM continues the turn the restart cut off, once.
- [ ] Kill the slot agent mid tool call. Only one coding agent works in the worktree afterwards.
- [ ] A chat whose conversation cannot be reopened starts anew in the same workspace.
- [ ] A prompt to a chat that was given up starts it again.
- [ ] `fullRestartRecovery` and its file are removed, along with `TestAMacTemporarilyKeepsTodaysReturnOfAChat_UntilMacRestore`.
