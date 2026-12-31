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
      (`handleAgentSession`, `agent-session-step.ts`)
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
- [x] Each guard deleted once (16); each turned its intended test red. A caller-scope condition beside
      them could never decide anything (the startup preservation refuses another owner first), so it
      was removed
- [x] A repeated start of a session that already ran a turn keeps its workspace: the machine's
      prompt report (`chatPromptEverReported`, ProjectData `session_state`), with its test through
      the real activity callback and an idle-only control (test review and completion check, HIGH)
- [x] Tests pin each half of the save check, every agent output role, the fresh-launch read
      against real D1, the last check before deletion, a fenced deletion, and the refusal of another
      owner's workspace
- [x] The callback answers before the machine is asked for the deletion. The first run on a Mac showed
      why: the deletion ends the program that waits for the answer, so neither side recorded the end.
      Order: `setTaskStatus` → `ownMachineStartFailureEnds` (decision on record) → `failSession` →
      `queueExplicitWorkspaceDeletion` (durable claim in NodeLifecycle, workspace `stopping`) → answer.
      The queue's alarm then asks the machine, after `WORKSPACE_DELETION_RETRY_BASE_MS`
- [x] A request cut off before the queue is finished by the machine's repeated callback; after it, by the
      queue alone. A repeat queues no second deletion. A test for each
- [x] `own_machine_start_failure.kept` and `.ending` carry the reason and the machine's answer as received
- [x] The machine sends a boolean `priorPromptAccepted` on every `agent_start_failed` callback,
      read again for each delivery attempt; anything it cannot read counts as accepted
      (`Server.priorPromptAccepted`, vm-agent `agent_start_failure_evidence.go`)
- [x] The server ends the workspace only on an exact `false`; `true` keeps it as `prompt_accepted`,
      anything else, or no field (an older machine program), as `prompt_state_not_reported`. The
      prompt-report and output checks stay as backstops
- [x] Tests: through the real callback route (missing, null, wrong type, true, false); in Go through
      the real create and start handlers (first start fails, repeated start fails after a prompt)
- [x] A start makes no extra read: the own machine is read with the workspace row at dispatch and
      kept in the runner's state (`handleWorkspaceDispatch`, `stepResults.ownMachine`). A run whose
      state has no value is not a fresh own-machine launch, so its workspace is kept. Budgets in
      `task-runner-start-legs` and `task-runner-start-round-trips` unchanged (a review showed that
      a lookup beside the step write could fail them on a busy runner)
- [x] Each new guard deleted once (10 in Go, 8 in the API); each turned its intended test red
- [x] Go: an accepted prompt written through the real handlers still counts after a restart, and
      another session's tab does not stand in for this one's (go and test reviews)
- [x] Docs: `guides/own-machines.md`
- [x] Staging2 + Mac, recorded on fa671bee6 (31 Dec, 00:39Z): a first-launch task whose agent could not
      start → 0 processes after 64 s, slot free after 98 s, workspace gone after 192 s; the control chat
      kept running and was then deleted normally. The first queued deletion was unconfirmed when SAM's
      5 s wait ended and the retry confirmed it, on the control chat too (idea
      `01MB2FBP688G5YRQA6NNPN8M88`)
- [x] Test: the callback is answered only once the workspace is marked `stopping`, with the real
      NodeLifecycle claim held open; passed first time, red when the claim runs after the answer

## Review questions, answered from the code

- **Can a repeated start report a failure over a healthy agent?** Not by itself. A failure is
  reported only when the agent is neither ready nor prompting (`selectAgentForInitialPrompt`); a
  repeat waits for a start in progress and leaves a ready agent alone. The prompt's text is recorded
  before the agent counts as prompting (`AcceptPromptRecorded`).
- **Is the machine's record there on an own machine?** Yes. The program does not start without its
  store (`openServerPersistence`), and the session's tab is written before the create request is
  answered (`handleCreateAgentSession`). If that write failed, the answer is `true`: kept.

## Known limits

- Files added from a terminal or by upload while the agent starts go with the workspace.
- If a different agent is selected while a start is still running, the first start counts as failed.
  The app does not do this for a task's chat.
- A message sent just before the workspace ends is lost with it. Hardening for both: idea
  `01MB4HS8QPJXTWYS7NT323DJH9`.

- Until the machine confirms the deletion (about three minutes), archiving or deleting the failed chat
  answers that its cleanup is pending, as for any deletion under way.
- If every repeat of the callback fails before the deletion is queued, the workspace stays until a person
  deletes it. The queue relies on its alarm, as for a person's Delete; no sweep repeats a lost one.

## Acceptance criteria

- A first-launch own-machine task whose agent cannot start leaves no processes and no slot.
- Rented VMs, wakes, first messages with attachments, failures after the agent ran, and older
  machine programs that ignore the flag keep today's behaviour.
- A workspace whose machine does not say `priorPromptAccepted: false` is never ended this way.

## Still open (part 2, idea `01MB3B9HHZZZT67PS9ZPNC69BH`)

- Machines running a program that ignores `freshWorkspace` keep reporting `agent_prompt_failed`.
- The other doors that end in `stopped`: cancel, the stuck-task sweep, the orphan sweep and the
  ProjectData timeouts.
