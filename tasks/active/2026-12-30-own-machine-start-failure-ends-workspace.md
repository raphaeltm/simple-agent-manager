# A task whose agent never starts on an own machine ends its workspace

## Problem

A task on a person's own machine whose agent cannot start (for example the default agent with no
provider connection) failed, and its workspace was marked `stopped` while its per-chat processes
kept running and the machine's slot stayed taken. Seen on staging2 at 16:50Z on 2026-12-30
(workspace `01MB3XRT2995Y3Q4BJJY2XDTFZ`, task `01MB3XRNY8ZYRYMDJSMKF1FWY5`).

## Research

- The failed callback (`routes/tasks/callback.ts`) → `cleanupTerminalTaskResources`
  (`services/task-terminal-cleanup.ts`) → `preserveFailedTaskWork` says `not_preservable`
  (the agent session is `error`) → `failSession` → `cleanupTaskRun` (`services/task-runner.ts`):
  the old stop request, D1 `stopped`, and the automatic deletion after `WORKSPACE_STOPPED_TTL_MS`.
- That automatic deletion waits for a saved chat on every node
  (`automaticDeletionPreservationAvailable`); on an own machine that is deliberate
  (`services/machine-kept-files.ts`: a workspace stopped with unsaved work stays until a person
  deletes it). It cannot tell unsaved work from nothing to save, so it is left alone.
- The machine already reports the condition: `reportInitialAgentStartFailure`
  (vm-agent `agent_session_start_helpers.go`) sends `agent_start_failed` when the first agent
  selection fails before any prompt, but only when the launch said `freshWorkspace`. Only Instant
  launches sent it, so a VM or own-machine start failure arrived as `agent_prompt_failed`
  (`taskCallbackErrorMessage`). The machine clears the flag only on the remembered copy of the
  session (`session_restart_memory.go`); the live session keeps it until the program restarts, so
  a repeated start request can report the name too. The server-side checks on the workspace, not
  the name, are what keep earlier work.
- The failed-task save (`preserveFailedTaskWork`) waits while the agent session is `running`. The
  machine reports the session's error separately and concurrently (`applyErrorFailureFanout`), so
  a decision taken after the save depends on which callback lands first (cloudflare review).
- A wake restores the saved runtime contract; the bootstrap forces `freshWorkspace` off whenever a
  snapshot is restored (`agent-session-bootstrap.ts`), including a degraded restore that starts a
  fresh agent over kept files.
- `insights-flow-stop-reasons.ts` counted `agent_prompt_failed%` as `agent_stopped`; the new name
  needs the same rule, and `classifyFailure` had no rule for `agent_start_failed` (Instant too).
- `queueInstantStartupFailureSleep` (the Instant startup branch) refuses any node that is not a
  cf-container, and sleeps rather than ends.
- An explicit deletion keeps no files on an own machine (vm-agent `machine/server.go`, kept only for
  an automatic deletion), as a person's Delete.
- Attachments sent with the first message are copied into the workspace (`#3393`,
  `transferWorkspaceAttachments` removes the staged copy), so only the workspace holds them.
- The name `agent_start_failed` and the server's own records do not prove that no agent worked in the
  workspace: a start can be repeated, and the machine's other reports travel separately. The failure
  report itself has to say it. The machine knows from the text it records when a prompt is accepted
  (`persistLastPrompt`: the session in memory, the chat tab in SQLite, so it survives a restart).

## Checklist

- [x] TaskRunner records `stepResults.ownMachineFreshLaunch` before the launch and sends
      `freshWorkspace` only for a live own machine, not a wake, no attachments
      (`ownMachineFreshLaunch`, `agent-session-step.ts`)
- [x] Failed cleanup ends the workspace with the explicit deletion when: signed start-failure
      callback, stored name `agent_start_failed`, live own machine (node row), the TaskRunner's
      record matches the agent session, workspace and node, and the chat holds no agent output
      (`endOwnMachineStartFailure`); anything else or any read error takes today's path
- [x] Workers test through the real callback with real D1, ProjectData, NodeLifecycle and
      TaskRunner state; rented-VM control; divergence case (`agent_prompt_failed` before any output)
- [x] Decide before the failed-task save, so the order of the machine's two callbacks does not
      matter; skip the "could not preserve" notice when ending
- [x] One D1 read of workspace facts: live own machine of the workspace's owner, no save of the chat
      or workspace, no other agent session in it; keep when task and workspace name different chats
- [x] The caller's ownership recheck runs right before the deletion
- [x] `classifyFailure` rule "Agent failed to start" (`packages/shared`), Insights stop reason
- [x] Tests for every guard, the callback race, a woken chat with kept files, end state (task,
      chat, notice, row, slot), an unconfirmed deletion and a failed read
- [x] Each guard deleted once (16); each turned its intended test red
- [x] A repeated start of a session that already ran a turn keeps its workspace: the machine's
      prompt report (`chatPromptEverReported`, ProjectData `session_state`), with its test through
      the real activity callback and an idle-only control (test review and completion check, HIGH)
- [x] Tests pin each half of the save check, every agent output role, the fresh-launch read
      against real D1, the last check before deletion, a fenced deletion and the caller scope
- [x] The machine sends a boolean `priorPromptAccepted` on every `agent_start_failed` callback,
      read again for each delivery attempt; anything it cannot read counts as accepted
      (`Server.priorPromptAccepted`, vm-agent `agent_start_failure_evidence.go`)
- [x] The server ends the workspace only on an exact `false`; `true` keeps it as `prompt_accepted`,
      anything else, or no field (an older machine program), as `prompt_state_not_reported`. The
      prompt-report and output checks stay as backstops
- [x] Tests: through the real callback route (missing, null, wrong type, true, false); in Go through
      the real create and start handlers (first start fails, repeated start fails after a prompt)
- [x] The own-machine lookup waits beside the step write, so a start waits for no extra D1 read
      (`task-runner-start-legs`, `task-runner-start-round-trips`: budgets unchanged)
- [x] Each new guard deleted once (8 in Go, 3 in the API); each turned its intended test red
- [x] Docs: `guides/own-machines.md`
- [ ] Staging2 + Mac: a first-launch task with the default agent fails at start → 0 processes, slot
      free, Mac log; control: a normal chat starts and stops as before

## Acceptance criteria

- A first-launch own-machine task whose agent cannot start leaves no processes and no slot.
- Rented VMs, wakes, first messages with attachments, failures after the agent ran, and older
  machine programs that ignore the flag keep today's behaviour.
- A workspace whose machine does not say `priorPromptAccepted: false` is never ended this way.

## Still open (part 2, idea `01MB3B9HHZZZT67PS9ZPNC69BH`)

- Machines running a program that ignores `freshWorkspace` keep reporting `agent_prompt_failed`.
- The other doors that end in `stopped`: cancel, the stuck-task sweep, the orphan sweep and the
  ProjectData timeouts.
