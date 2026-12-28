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
registered at start and listed as `starting` while it comes back, and the chat list reads a host's
published status instead of waiting for an agent start; unreadable kept files are recorded as
`agent_session.settings_unreadable` and malformed ones removed; each attempt is recorded as a node
event; a chat marked failed is cleared before its attempt; a host that is already ready or prompting
is left alone, and attempts stop when the record is gone or the workspace takes no agents; a chat
whose host was made on the main checkout is not opened outside its worktree; removing a workspace
removes its chat records; turn start and end are written to the record; and a chat whose model
endpoint address carries a user name, password or query is no longer kept (main kept and resumed
it, writing that address to disk). A chat whose coding agent never opened a conversation stays
unregistered, as before. Most of these are unit-tested only with the rented-VM configuration; the
own-machine configuration is covered by the three `TestAnOwnMachineTemporarily…` tests and
`testChatResumes`. None is proven live on an own machine.

The kept file is not out of the coding agent's reach on an own machine. The slot agent keeps its
state in the slot's `state/` directory (`slotManager.environment` in
`packages/vm-agent/internal/machine/slots.go`), and the slot agent and the coding agent run as the
same user (in one slot container on Linux, as the workspace's macOS account on a Mac). The file
holds no credential, and this was already so on main, but the task's limit for anything persisted
for a restart ("not readable by the coding agent or the workspace container") does not hold there.

Not applied on own machines: ending leftover coding agents before the first start. The slot agent
runs with `CONTAINER_MODE=false` (`packages/vm-agent/internal/machine/slots.go`), so
`upsertWorkspaceRuntime` records no previous agents (`workspace_routing.go`) and `endPreviousAgents`
does nothing. Whether a killed slot agent can leave a coding agent behind, on Linux or Mac, is not
known.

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
- [ ] Leftover coding agents of a killed slot agent are found and ended before a chat reopens, on Linux
      and on Mac (today the slot agent records none, see above), with a test through the slot agent's
      real configuration (`CONTAINER_MODE=false`).
- [ ] The kept per-chat files on an own machine are moved where the coding agent cannot read them
      (for example kept by the machine service, outside the slot), with a test that the coding
      agent's user cannot open them.
- [ ] A chat whose conversation cannot be reopened, or whose agent never opened one, starts anew in
      the same workspace.
- [ ] A prompt to a chat that was given up starts it again.
- [ ] `fullRestartRecovery()` and its file are removed, along with the three
      `TestAnOwnMachineTemporarily…_UntilOwnMachineRestore` tests in `session_restart_rented_test.go`, and the own-machine
      assertions in `testChatResumes` (`session_restart_memory_test.go`) expect the restart reports.
