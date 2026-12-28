# Bring chats on own machines back after their agent restarts, like on rented VMs

## Problem

When the VM agent restarts on a rented VM, its chats come back through the full restore path
(`packages/vm-agent/internal/server/session_restart_resume.go`):

- a fresh start in the same workspace when the conversation cannot be reopened;
- SAM is told of the return and of a turn the restart cut off, and continues that turn;
- a chat that was given up is started again by its next prompt.

On someone's own machine, Linux or Mac (`RESUME_SESSIONS_ON_START`), chats keep the earlier
behaviour: each attempt only reopens the conversation. SAM is sent no restart report: a chat that
comes back says `idle`, and an attempt that fails says `error` and marks the chat failed. The
switch is `fullRestartRecovery()` in `packages/vm-agent/internal/server/session_restart_platform.go`,
off whenever `RESUME_SESSIONS_ON_START` is set.

What the restore change does apply on own machines too, without the switch: a returning chat is
registered at start and listed as `starting` while it comes back; leftover coding agents of an
earlier run are ended in the workspace's container before the first start
(`endLeftoverAgentsAtStart`); unreadable kept files are recorded as `agent_session.settings_unreadable`
and malformed ones removed; each attempt is recorded as a node event; a chat marked failed is cleared
before its attempt; and a chat whose host was made on the main checkout is not opened outside its
worktree. Unit tests cover these; none is proven live on an own machine.

## Context

Found while doing task `2026-12-28-vm-agent-restart-ends-running-chats.md` (PR #3351, branch
`sam/vm-agent-restart-rented-4jmz8h`). The restore is proven live on staging rented VMs. A GCP own
Linux machine was prepared on 2026-12-28 but the proof needs staging (sammy.party), because adding a
machine refuses agent sign-ins and staging2 has only those, and staging was held for a Mac proof that
night. No Mac was free either.

## What each proof needs

- **Own Linux:** staging (sammy.party) running the change, signed in as the smoke user (token login),
  a Linux machine added to a test project (a GCP e2-standard-2 with Ubuntu 24.04 in the test account is
  enough; label it with the task id, delete it within 2 hours and confirm by listing). The slot
  agent runs under `slot-init` in the workspace's container; killing it ends the container and the
  machine service starts it again, so test both a clean stop and a kill of the slot agent.
- **Own Mac:** a rented Mac with the staging build, without displacing other Mac work. Each workspace
  runs as its own macOS account, not a container, so "one coding agent per worktree" must be checked
  for that layout.

## Acceptance Criteria

- [ ] On an own Linux machine, restart the slot agent under a running Claude chat and a running Codex
      chat. Each chat comes back in its conversation, and SAM continues the turn the restart cut off,
      once, without sending the cut-off message again.
- [ ] Kill the slot agent mid tool call. Only one coding agent works in the worktree afterwards, and
      SAM tools still answer.
- [ ] The same two checks on an own Mac.
- [ ] A chat whose conversation cannot be reopened starts anew in the same workspace.
- [ ] A prompt to a chat that was given up starts it again.
- [ ] `fullRestartRecovery()` and its file are removed, along with
      `TestAnOwnMachineTemporarilyKeepsTodaysReturnOfAChat_UntilOwnMachineRestore`, and the own-machine
      assertions in `testChatResumes` (`session_restart_memory_test.go`) expect the restart reports.
