# A VM Agent Restart Ends Every Chat on a Rented VM

**Created**: 2026-12-28
**Classification**: `cross-component-change`, `business-logic-change`
**Found by**: live staging test for PR #3329 (local SAM tools proxy); not caused by that PR.

## Problem

Restarting the VM agent process on a rented VM ends every chat running on that node, and the
chat's next prompt fails instead of recovering it. This was observed on a forced operator restart
on staging (the operations action `restart_vm_agent`); a crash that systemd's `Restart=always`
brings back takes the same path.

What the user sees: the chat ends (status stopped), and their next prompt answers "Wake failed:
SAM could not find the retained sleep snapshot for this conversation." The restart itself also
takes about 95 seconds, because systemd waits 90 seconds for a leftover `docker` child of the old
process before restarting it.

Observed on staging (`sammy.party`), 2026-12-28, node `01MAXKZQWK8F86CXK90H51387T`, Codex chat
`262471e1-12b5-4b07-b773-208d0150b1bb`:

1. 06:20:31 the operations action restarted the agent. The old process stopped the chat's agent
   (SIGTERM) and exited at 06:20:34.
2. systemd waited until 06:22:04 for a leftover `docker` child in the unit's cgroup (likely the
   long-running `docker events` watcher, `internal/resourcemon/docker_events.go`) and killed it,
   so the node was without an agent for about 95 seconds.
3. The new process started at 06:22:09 with no SessionHost for the chat: rented VMs do not keep
   what a chat needs on disk (`RESUME_SESSIONS_ON_START` defaults to false,
   `internal/config/config_load.go`; only machine slots set it, `internal/machine/slots.go`).
4. 06:25:37 the stuck-task sweep failed the task: "Task runtime is conclusively gone after
   reconciliation grace (task_agent_host_stopped)" (`apps/api/src/services/task-runtime-liveness.ts`).
   The workspace and chat moved to stopped.
5. The prompt the user had sent at 06:23:56 then tried a snapshot wake and ended with
   "Wake failed: SAM could not find the retained sleep snapshot for this conversation.
   (sleeping_snapshot_missing)" (`apps/api/src/services/session-recovery.ts`): no sleep had
   happened, so there was no snapshot.

The workspace container and its files were intact the whole time. Only the agent's in-memory
SessionHost was lost.

## Acceptance Criteria

- [x] A VM agent restart on a rented VM brings each running chat back on its existing workspace
      (the machine-slot resume path, `internal/server/session_restart_memory.go`, is the prior art)
      or, if that cannot be done, the next prompt starts the agent again on the same workspace
      instead of failing.
- [x] The task-liveness probe does not fail a task for a missing agent host while the node's agent
      has just restarted and can still bring the host back.
- [x] The restarting process exits within the systemd stop timeout (no leftover `docker` child
      holding the unit for 90 seconds).
- [x] A test drives a real agent restart with a running chat and asserts the chat answers the
      next prompt.
- [x] Both restart kinds are covered: a clean restart (SIGTERM) and a killed process (SIGKILL), for a
      Claude chat and a Codex chat, idle and mid-reply, live on staging. All eight cells ran across
      c479d7fad (2026-12-28) and 8e5762f48 (Claude idle SIGKILL, 2026-12-29 12:00Z); see the PR body.

Evidence for the ticked boxes: 1, live on staging2 at c0875d1d2 for Claude (Verification Notes) and
`TestAgentRestartOnARentedVMKeepsItsChats`; 2, the stuck-task sweep test (Verification Notes); 3, PR
#3342 (merged 97081d2, `KillMode=mixed`, measured on a real VM); 4, `session_restart_rented_test.go`
and `session_restart_container_integration_test.go`. Box 5: all eight cells ran live (c479d7fad and
8e5762f48). A workspace that has no chats when its agent restarts is deferred
to `tasks/backlog/2026-12-28-workspace-without-chats-after-agent-restart.md`.

## Research Findings

- **The verdict has no grace after a restart.** `scheduled/stuck-tasks.ts` counts its 5 minutes
  (`DEFAULT_TASK_DO_MISMATCH_GRACE_MS`) from the task's `started_at`, not from the moment the host
  went missing. A task older than 5 minutes can be failed by the first sweep after the restart.
- **A planned sleep hides the verdict for an idle chat.** Live on staging2 (2026-12-28, `main` `04d9942ec`,
  Claude chat, idle, SIGTERM): the host stopped at 14:11:16Z and the next agent was ready at 14:13:05Z
  (109 s). Three sweeps then read `task_agent_host_stopped` and withheld the verdict
  (`stuck_task.preserved_sleeping`), because an idle chat already has a sleep scheduled. A prompt cancels
  that sleep, so it is the user's own next prompt that exposes the chat to the verdict. A chat that is
  mid-reply has no such shield.
- **The workspace comes back without a status.** After the restart the same chat's planned sleep failed
  ("workspace is not running/recovery (status: )"): the agent rebuilds the workspace from its database
  with an empty status, so it can neither sleep nor be saved.
- **A turn cut off by a restart is lost silently.** Crash recovery of the coding agent ends the turn as
  `recovered`; an own machine reports idle after a restart; a clean stop closes the turn as `cancelled`.
  None continues it. Eviction does: the VM agent reports `interruptedWork` and SAM queues one durable
  continuation prompt (`queueRestoredSessionPrompt`, `services/restored-session-prompt.ts`).
- **A prompt outlives the restore.** SAM retries a prompt that finds no agent for 60 minutes
  (`DEFAULT_PROMPT_DELIVERY_TTL_MS`), at most 5 minutes apart. Host setup is limited to 15 minutes
  (`DefaultSystemProvisioningTimeout`), so the worst case is 15 + 31.5 = 46.5 minutes of attempts, about 48 with each attempt's report (up to 10 s each, `ACP_ACTIVITY_REPORT_TIMEOUT`).
- **The verdict reads what the node lists** (`probeTaskAgentHost`): `starting`, `ready` and
  `prompting` are live, a missing entry or a session without a host is conclusive death, and an
  unreachable node is inconclusive. A restarted agent serves HTTP at once and lists nothing.
- **Nothing on a rented VM restores the host.** `ResumeRememberedSessions()`
  (`session_restart_memory.go`) runs only in standalone mode and only with
  `RESUME_SESSIONS_ON_START`, which only own-machine slots set.
- **Host setup repeats on every agent start** (`provision.Run`), including `systemctl restart docker`.
  Containers survive it (`live-restore`), `docker exec` streams do not, so an agent restored before
  setup finishes would be cut off. A restore must wait for `waitForSystemProvisioning`.
- **A prompt for a chat without a host is refused** (`handleSendPrompt`, 404), although the
  workspace, the MCP servers (state database) and the coding agent's own history are on the VM.
- **Ending a `docker exec` client does not end its process in the container.** After a killed agent
  the old coding agent may still run in the workspace; it must be ended before a new one opens the
  same conversation. Every such process carries `SAM_ACP_PROCESS_OWNER` (`process_container.go`).

## Restore: Transition Table (design agreed 2026-12-28)

One record per chat on the VM (`rememberedSession`), written by the agent only. "Listed" is what
`handleListAgentSessions` answers, which is what the control plane's verdict reads.

| State                  | Event                                      | Next state                | Durable effect                      | Listed as                             |
| ---------------------- | ------------------------------------------ | ------------------------- | ----------------------------------- | ------------------------------------- |
| Running                | clean stop or killed process               | Down                      | record unchanged (status `running`) | node unreachable: inconclusive        |
| Down                   | agent starts                               | Pending                   | none                                | `starting`, before HTTP is served     |
| Pending                | host setup finished                        | Opening (attempt 1)       | none                                | `starting`                            |
| Pending                | host setup failed                          | Lost                      | none                                | no host                               |
| Opening                | conversation opened                        | Running                   | conversation id saved               | host status                           |
| Opening                | attempt failed, attempts left              | Opening (after a delay)   | none                                | `starting`                            |
| Opening (last attempt) | conversation cannot be opened              | Running, new conversation | new conversation id saved           | host status                           |
| Opening (last attempt) | agent cannot start at all                  | Lost                      | none                                | no host: the existing verdict applies |
| Lost                   | prompt arrives                             | Opening                   | none                                | `starting`                            |
| Pending, Opening       | owner stops or suspends the chat           | Stopped                   | record status saved; SAM told a plain `idle` (`noteReturnEnded`, repeated until SAM answers, not over a chat with an agent again), also when host setup then fails | not running |
| Opening                | conversation opened in another checkout    | Running                   | cut-off turn given up for good (`restoredReport`) | host status |
| Any                    | workspace deleted, evicted or put to sleep | Gone                      | record deleted                      | absent                                |

Refused, each needing a test:

- Opening a chat whose owner stopped it after the agent started (the current status is read again under
  the lifecycle lock, not the one read from the file).
- Two starts of one chat at once (a prompt during Pending or Opening does not begin a second one).
- Saving a record after its workspace was removed (a late conversation update must not bring it back).
- Opening a conversation while the previous agent process still runs in the container.
- Opening anything before host setup ends (setup restarts Docker, which cuts every `docker exec`).

Bound (rule 81): host setup (at most 15 minutes), then 10 attempts of at most 3 minutes, 10 seconds apart: 15 + 30 + 1.5 = 46.5 minutes, about 48 with each attempt's report (up to 10 s each), under the 60-minute prompt expiry.

## Implementation Checklist

- [x] Move the task to active; fix the link in the archived proxy task
- [x] Reproduce the failure on `main`: SIGTERM and SIGKILL, idle and mid-reply; record what happens
      (Not rerun on staging as a separate step. The failure on `main` is recorded from production in this
      task's research and from the earlier attempt's runs; the real-restart tests reproduce it locally: with
      `remembersSessions` off, `TestAgentRestartOnARentedVMKeepsItsChats` fails for both a kill and a clean
      restart, since nothing of the chat is on record for the new agent, as on `main`.)
- [x] Name the leftover child that holds the stop for 90 s, from the node itself (docker run --sig-proxy=false; PR #3342)
- [x] Send the design to the coordinator and wait for the reply before building the restore path
- [x] Transition table for the restore (states, events, durable effects, refused operations)
- [x] Fix the slow stop (own first PR): #3342, merged 97081d2
- [x] Keep one file per chat on rented VMs too; delete it when the chat or workspace ends; skip and record a
      malformed file; at start remove files of workspaces that no longer exist
- [x] At start: bring back workspaces as running, list remembered chats as `starting` before HTTP is served,
      open them after host setup; no chat delays the node's readiness or another chat
- [x] End the previous coding agent in the container before opening the conversation again
- [x] Last attempt starts the agent fresh; a prompt that finds no agent starts it too
- [x] Report the restored chat with "turn cut off" yes or no; SAM queues the existing continuation once,
      with a restart notice
- [x] Cap automatic continuations per chat (count in a time window, reset by a turn that completes); at the
      cap, stop and show why
- [x] Visible "agent restarting" state; each restore attempt and its reason stored for later queries
- [x] Refusals: "agent could not be started again" instead of "snapshot missing"; the 60-minute expiry is
      visible with its reason
- [x] Own machines: decided by the coordinator on 2026-12-28 (no staging turn for an own-Linux proof tonight).
      The restore's continuation, fresh start, restart reports and next-prompt start are off on every own
      machine, Linux and Mac (`fullRestartRecovery()`); the parts that still apply there are listed in
      `tasks/backlog/2026-12-28-own-machine-restart-restore.md`. A conversation that will not open on an
      own machine still ends in an error SAM is told of, as on `main`
      (`TestAnOwnMachineTemporarilyReportsAChatThatWillNotOpen_UntilOwnMachineRestore`)
- [x] Real-restart tests (idle, mid-turn, prompt while `starting`, sleep and wake after a restore, no second
      coding agent, one failing chat beside a healthy one); each new guard removed once to see its test fail
- [x] Docs in the same commits as behaviour changes
- [x] Live proof, staging MP4, cleanup. Claude only: Codex is not run live (the Codex config on staging
      is reserved for other work); its cells ran on c479d7fad. Final live runs on f021dbf02, accepted by
      the coordinator for the later heads (tests, main, and the Codex P1 retry below, none of which the
      live runs exercise).

## Verification Notes (2026-12-28, take-over)

- Mutation proofs, API (`agent-restart-report.test.ts`, `vm-prompt-delivery-task-starting.test.ts`): cap, window,
  once-per-turn, no-task, given-up, idle-only, delivery id, merged attempts, handler, never_slept, snapshot-missing,
  awake branch, awake expiry and human-only each turn at least one test red.
- Task liveness: a host listed `starting` keeps the task through the real stuck-task sweep; reading `starting` as
  stopped turns that test red. Removing it from the live set alone leaves it "unknown", which also keeps the task.
- VM agent: resuming chats one after another turns `TestAChatThatHangsOnItsWayBackDoesNotHoldUpAnother` red in 10 s;
  dropping the "running" upsert turns `TestAgentRestartOnARentedVMKeepsItsChats/killed` red.
- After every attempt fails (including the fresh start) the VM lists no host and the existing verdict applies; the
  next prompt starts the agent (`resumeForPrompt`).
- Review fixes (2026-12-28 evening), each guard reverted once and its test red:
  - security: no chat kept whose endpoint address carries a credential (`TestAChatWhoseEndpointAddressCarriesAKeyIsNotKept`);
    a stopped chat's unreadable record and unfinished writes removed (`TestNothingOfAStoppedChatStays`, three guards);
    SAM redacts the reported reason (`shows and keeps no secret ...`). M3 (the continuation count comes from the
    agent) is kept by design: only the agent knows when a turn finished normally, and a caller holding the workspace
    callback token can already make the chat's agent work; reasoned in `agent-restart-report.ts`.
  - validator: a finished turn drops an unreported cut-off (`TestTellingSAMOfAReturnEnds`); the cut-off message is
    refused by the restarted agent (`TestSAMHearsOfTheTurnARestartCutOff`, test agents now get a runtime id per
    process); the restart notice is asserted; container tests read the id from stdout (pull-safe, run with
    `alpine:3` removed); main wiring pinned (`main_resume_test.go`, red when resume moves after serving); a given-up
    chat with an open task is told its task ends (the sweep's dead-runtime path ends it after the mismatch grace,
    checked in the real sweep), without a task it is told a message restarts it; give-up messages bounded to one per
    return (`TestAPromptStartsAChatThatWasGivenUp`).
  - Full race run of `internal/server` and `internal/acp`: green except three tests that read this workspace's
    `CODEX_HOME`; they pass with it unset.
- Sleep and wake after a restore: `TestAChatBroughtBackSleepsAndWakes` (the sleep keeps the conversation, a restart
  leaves a sleeping chat asleep, the wake reopens the conversation and answers); red when the suspended status is not
  restored. `WorkspaceRuntime.PreviousAgents` is now read and cleared under `workspaceMu`
  (`TestEndingLeftoverAgentsRacesNoCopyOfTheWorkspace` reports a data race without it).
- First live run, staging2, commit e8c7a035b, Claude chat on a GCP node (20:10–20:26Z): SIGTERM and SIGKILL during a
  `sleep 90` tool call both came back with the restart notice, without the cut-off command run again; one coding agent
  in the container after the kill; sleep then wake after the restore answered with the conversation remembered. Test
  node deleted.
- PR #3342 main CI green (run for 97081d2). Restore PR opened as draft #3351.
- Open: final live proof on the final head (Claude and Codex, mid-reply, SAM tools listener), staging video, GCP
  own-Linux proof, validator and go-specialist re-runs, CodeRabbit. Staging2 turn from 21:10Z.
- 21:05Z: head 2a9373a4c deployed on staging2. The shared staging2 sign-in budget is spent until about 21:50Z, so the
  Claude and Codex proof starts then (one sign-in), with the staging2 hold extended. Own-Linux proof: GCP test VM
  (e2-standard-2, Ubuntu 24.04, labelled with this task id) created 21:01:01Z, to be deleted by 22:57Z; it has no
  service account (the one first named does not exist; a first create at 20:57Z made nothing). The machine is added on
  staging (sammy.party, smoke user), because adding a machine refuses agent sign-ins and staging2 has only those.
- 21:10Z, coordinator decision: an own-Linux proof cannot get a staging turn tonight (the queue holds a
  several-hour Mac run). The GCP test VM (created 21:01:01Z) was deleted at 21:06:13Z; at 21:10:29Z a lookup
  returned 404 and a list by its task label returned no instance. Nothing else was created (default network).
  The staging place was given up.
  `fullRestartRecovery()` is now off whenever `RESUME_SESSIONS_ON_START` is set (own Linux and Mac),
  replacing the Mac-only switch. `TestAnOwnMachineTemporarilyKeepsTodaysReturnOfAChat_UntilOwnMachineRestore`
  and `testChatResumes` (main's assertion: SAM hears one `idle` and nothing else) both go red when the
  switch is forced on for own machines. One backlog task covers own Linux and Mac:
  `tasks/backlog/2026-12-28-own-machine-restart-restore.md`, which also lists what the change still does
  on own machines without the switch.
- Review fixes, commit c0875d1d2 (go-specialist M1-M4), each guard reverted once and its test red:
  - M4: a restart during a chat's first start no longer reports `error` or records
    `agent_session.start_failed` (`TestARestartDuringTheFirstStartReportsTheFirstTurn`; red without
    `RetryFailedStart(true)` before the stop, and red without the `agentsAreEnding` check).
  - M3: a returning chat keeps its interaction settings (`TestAChatBroughtBackSleepsAndWakes` asserts the
    interaction bridge; red without restoring `Interactions`).
  - M1: a chat brought back clears its retry-failed-start mark (no test of its own; noted in the PR).
  - M2: `suspendSessionHost` calls `Suspend()` outside `sessionHostMu` (no test of its own; noted in the PR).
  - Full `go test ./internal/server/ ./ ./internal/acp/` green at c0875d1d2.
- Live run at c0875d1d2, staging2, Claude chat on a fresh GCP node (21:56-22:21Z):
  - idle SIGTERM: restart 22:03:30, the chat answered at 22:03:44;
  - SIGTERM mid-turn after a tool call: restart notice 39 s later, the turn continued, the cut-off tool call
    was not run again;
  - SIGKILL mid tool call: restart notice 23 s later; one `claude-agent-acp` in the container afterwards;
    `workspace_read` (SAM tools) answered;
  - sleep 22:15:02, wake prompt 22:16:05, accepted 22:17:40 after the wake, answer 22:17:45 with the whole
    conversation remembered;
  - the activity history holds `agent.restart` (returning, back, continued) and the continuation deliveries.
  - Stale "Agent went quiet" notice seen after the continued turn and after the woken turn: the browser marks
    working on any agent message, and the last messages can land after the idle push. Pre-existing web
    behaviour, filed as `tasks/backlog/2026-12-28-chat-working-indicator-late-agent-message.md`.
  - Codex was blocked: the staging2 AI gateway is out of credit (upstream 402; the coordinator confirmed).
  - Cleanup: chats stopped, all nodes deleted (list empty), the test user's Codex agent settings deleted
    (GET shows defaults), staging2 released at 22:24Z.
- Claude video: Library file `01MAZC9H2MA83P1RT5NR14F63J` (`/pr-evidence/3351/staging.mp4`, 57 s, 10 scenes).
- Validator re-run at c0875d1d2: FAIL on documentation only (own-machine file readability, PR wording, plan for
  the remaining live rounds); fixed in the docs, the PR body and this file.
- Coordinator condition 1 (event 84a4b7ea): an own machine already wrote the per-chat file on main, for its own
  resume. Not writing it would end that resume, so it now writes exactly main's fields there and no turn fields
  (`TestAnOwnMachineTemporarilyWritesTheRecordAsBefore_UntilOwnMachineRestore`, through the real start
  handler). The coordinator accepted this (event 2e84cb64). Commit e11a8adb5, with the go-specialist
  re-review fixes.
- go-specialist round 3 on e11a8adb5: no critical or high finding. Fixed:
  - M1: one helper clears the restart mark, and only while the agent is not ending, under `sessionHostMu`.
  - M2: workspace stop, eviction and degraded restore keep a stopping host's SAM tools port refused.
  - M3: the new tests drive the six real stop paths, and the host made while ending, with each revert going
    red in its own case.
  The LOWs are in the PR's Untested Gaps.

## Morning turn on staging (coordinator decision 2026-12-28 22:14Z)

The merge waits for this turn. A sleep and wake of this chat's workspace drops untracked files; the workflow state
is kept in `~/keep/t4tp5r-do-state.md` as well. Staging was reserved at 03:21Z (turn 04:31Z). Staging (sammy.party) belongs to the Mac proxy task
`01MAXAJDX71BN0KBAC5SD3SJ5V` until 06:00Z; queue behind it. A SAM schedule wakes this chat at 05:20Z.

1. `node scripts/deploy/staging-service.mjs status staging`; reserve when free (label and task id); deploy the
   final head (`deploy staging --wait`, exit 75 means rerun `job ... --wait`). Delete staging nodes first.
2. Sign in with the smoke user (token login); its own Codex accounts are active on staging, so no AI gateway
   credit is needed.
   How the rounds end the VM agent: the staging2 restart-lab test project's repository has a devcontainer whose
   `initializeCommand` (run on the VM host) installs a watcher unit (`.devcontainer/host.sh`) and bind-mounts its
   directory at `/samlab`. The chat writes `term 20`, `kill 20` or `unit 20` to `/samlab/cmd`, and the watcher
   sends SIGTERM, SIGKILL or a unit restart to the VM agent 20 s later, logging to `/samlab/log`. On staging the
   same repository files go into the test project there. Test projects only.
3. Codex rounds, on a fresh node: idle SIGTERM, idle SIGKILL, SIGTERM mid-reply, SIGKILL mid tool call, a
   follow-up whose answer needs a tool result, `workspace_read` after the restart (SAM tools listener). Check
   one coding agent in the container after the kill and no re-run of the cut-off tool call.
4. A Claude idle SIGKILL round.
5. Own-Linux check (coordinator 22:47Z: restore stays off on own Linux and Macs; this is not a restore
   proof). One GCP e2-standard-2, Ubuntu 24.04, labelled with this task id, created only while holding
   staging, deleted within 2 hours and confirmed by listing. Add it to a test project and run a chat;
   restart the slot agent. Show: the chat recovers as on main (the conversation reopens, nothing is
   continued, SAM hears no restart report), and the chat's record has only main's fields (no turn
   fields). If the Mac task's hold leaves no room for it before the report, tell the coordinator.
5b. Rootless Docker (#3338, coordinator): whichever of #3338 and #3351 merges second owes one staging restart
   check with the rootless switch on (the workspace container runs on the Docker user's own daemon). Before the
   morning deploy, check whether #3338 is on main; if it is, rebase and add a switch-on restart round (one coding
   agent after a kill, the chat comes back).
6. Record, render a new MP4 from the Claude and Codex rounds, upload, verify. Clean up, release staging.
7. Report to the coordinator before merging; then mark the PR ready, request CodeRabbit, wait, merge.


## Morning turn results (2026-12-29, staging)

Commit c479d7fad (the restore code as it stands; later commits change only the restart capsule and its marker).
A Codex chat (smoke user's own Codex account) and a Claude chat on one fresh node; the lab watcher signals the
VM agent.

- [x] Codex idle SIGTERM: idle again 18 s later, no notice; a follow-up answered with a tool result; SAM tools answered.
- [x] Mid tool call: Codex SIGTERM, Claude SIGKILL. Restart notice, cut-off tool call not run again, one coding
  agent in the container after the kill, SAM tools answered.
- [x] Mid reply: Codex SIGKILL, Claude SIGTERM. Both turns continued after the notice.
- [x] Idle: Codex SIGKILL, Claude SIGTERM. Both answered follow-ups with tool results.
- [x] Sleep and wake after a restore (Codex): the woken chat read its marker file and SAM tools answered.
- [x] Own Linux (GCP machine added while holding staging): the chat's record has exactly main's 11 keys, mode
  0600. Not checked live: that the conversation reopened, nothing was continued and SAM got no restart report
  (unit-tested only; listed under Untested Gaps in the PR). The machine was deleted and its absence confirmed.
- [x] Claude idle SIGKILL: not run in the morning turn; ran on 8e5762f48 (2026-12-29 12:00Z), with the capsule shown and cleared.

The same run showed the "Agent restarting" capsule on the wake too, because main reports `recovering` at every
agent start. Fixed before merge (coordinator event):

- [x] The restart report's `agentRestart.startedAt` is kept in a new nullable DO column,
  `session_state.agent_restart_started_at` (DO migration 083, additive), set only while the activity is
  `recovering` and cleared by any other activity; carried in the activity broadcast and session snapshot,
  including the plan merge in `chat-agent-state.ts`. The web shows the capsule only with the marker.
- [x] A distinct activity value or reason was rejected: every working-set and denylist over activity would need
  it, main's own start re-reports `recovering` mid-restart, and `activity_reason` is nulled on working reports.
  Trade-off: a crash of the coding agent alone no longer shows the capsule.
- [x] DO and D1 migration safety checks pass; cloudflare-specialist read: 1 HIGH (plan merge dropped the marker)
  and 1 LOW (second restart kept the first start) fixed, each with a test proven red on revert.
- [x] Final validator LOWs: a chat stopped during a return leaves no marker for its wake (test); the restart's
  own "could not tell the agent to continue" wording is tested.

Still to do:

- [x] Capsule re-check on 8e5762f48 (12:00Z): a first start (no capsule, chat content visible), a Claude idle
  SIGKILL (capsule shown, then cleared), a sleep and wake (no capsule, chat content visible). The restart in a
  chat that already has a plan could not be produced live; Raphaël approved covering that case by tests only
  (inbox ask 01MB0WC8AR049G9SJ597BSWQS2, about 13:40Z: "Yeah, tests only is fine"). Test: "keeps the agent
  restart marker through the plan merge" (`chat-agent-state.test.ts`).
- [x] Annotated MP4 for 8e5762f48 and e9931a26e uploaded and verified (Library `/pr-evidence/3351/`).

2026-12-29 afternoon (merged main with #3366 as 2658d2ad6, then d7217a063 and c58b41245):

- [x] Security review of the final diff: no CRITICAL or HIGH. LOW1 (a limit of 20 never stopped a chat: the
  agent kept 20 cut-off turns, now 21) and LOW3 (the sessions folder is now in #3366's state-folder sweep)
  fixed in d7217a063 with tests proven red on revert; delta review PASS. MEDIUM (the count comes from the
  agent) kept by design. LOW2 deferred to
  `tasks/backlog/2026-12-29-leftover-agent-cleanup-without-privileged-exec.md`.
- [x] Validator on the final diff: no CRITICAL or HIGH.
- [x] Follow-up, not for this PR: `TestStoppingAChatOnItsWayBackHoldsUpNoOther` takes about 15 s under
  `-race` (it waits out 4000 ms load and init timeouts). Tracked in
  `tasks/backlog/2026-12-29-stopping-chat-restart-test-duration.md`.
- [x] Race time: internal/server under `-race` takes about 69 s longer than on main (local, back to back:
  688.6 s against 619.6 s), which would push CI past go test's 600 s per-package limit. #3377
  (internal/server race shards ^Test[A-M] / ^Test[N-Z]) is on main (8ed4983ad) and merged in as
  a58b68f86; `scripts/ci/vm-agent-race-shards.sh check` passes (1119 tests, each in one shard).
- [x] Staging turn shared with #3366: a Claude chat on a fresh node, VM agent killed, capsule shown
  and cleared, a follow-up answered; #3366's "Agent state file modes" log line owner-only before and after
  the restart. Ran on f021dbf02 (16:52–17:11Z, staging released 17:11:37Z), plus a mid-reply kill that
  continued once. The coordinator accepted these runs for the head after merging #3377, whose runtime
  diff touches nothing they exercised (PR body, Validation); new MP4 rendered for each later head.
- [x] Codex review (two P2s, both real), fixed in 2601514af with tests proven red on revert:
  - The continuation window counted when cut-off turns began, so a long turn cut off twice within a
    minute could be continued for ever. The agent now records when each cut-off happened
    (`rememberCutOff`), and SAM counts those (`continueCutOffTurn`).
  - The repeated settling report always said `idle`. A message the restored agent took meanwhile was
    then shown as idle. Each repeat now says what the agent is doing (`restartReportActivity`), and SAM
    settles on a report that says `restored`, or on `idle`. New contract case `backDuringTurn`.
- [x] Marked ready 14:18Z; CodeRabbit dispatched (run 52539612692).
- [ ] PR body refresh, CodeRabbit outcome, report to the coordinator before merging.
- [ ] Rootless Docker restart check, owed by whichever of #3338 and #3351 merges second (#3338 not on main yet).

2026-12-29 late afternoon (review round after the PR went ready; heads fcaa32991 to 1eb953083):

- [x] CodeRabbit (14:43Z, 16 inline incl. one MAJOR, 4 in review bodies): every finding fixed or answered,
  0 unresolved threads; review-body answers in PR comment 8191017475. Fixes: fcaa32991 (repeat and late
  reports decide the same; a late give-up says nothing), a2a568644 (capsule stays while a message waits and
  counts from the restart), d374936fd (an expired message that may already be running asks for no resend),
  927e7239d (docs: privileged-devcontainer caveat, own machines, open-task condition, ~48 min bound).
- [x] Codex: 02ec88ac1 (a repeated "chat is back" report speaks for the current agent), c52feb5ed (a refused
  report logs SAM's answer, redacted), c7c3f6617 (the settled activity is reported by the chat's current
  agent), each with a test proven red on revert.
- [x] Earlier review fixes: bf002014f (another checkout does not continue the cut-off turn), bbb4d6c7d
  (`noteReturnEnded` for a chat stopped or slept on its way back), c646073c7 (turn start reported only while
  its attempt is open; a given-up report not repeated over a chat that came back).
- [x] Validator on 927e7239d and f021dbf02: H1 flaky `TestAChatStoppedDuringItsReturnStaysStopped`. The first
  fix (c7c3f6617) waited for any `recovering`, which the first agent's own start also reports; the final fix
  counts only restart-path reports (no `restartCount`): it waits for the announcement and expects exactly one
  plain `idle`. 300 runs without `-race` at `-cpu=2` and 10 under `-race` pass (the validator saw 4 of 400 and
  28 of 120 red). M1 and the two f021dbf02 windows now have tests through the real restore, each proven red on
  revert: `TestAChatWhoseWorkspaceGoesDuringItsReturnIsNotComingBack`,
  `TestAChatResumedWhileItsReturnIsReportedStaysWorking`, `TestASuspendedChatIsNotToldItCouldNotStartWhenHostSetupFails`.
  L5 fixed in 1eb953083 with two subtests proven red; L4 docs fixed. Still without a test of its own: the
  give-up branch's caller of the settled activity report (validator LOW).
- [x] Security deltas: cad04661e..927e7239d PASS (0 findings); c52feb5ed PASS (2 LOW, noted in the PR);
  c52feb5ed..1eb953083 PASS (2 LOW, fixed in f021dbf02).
- [x] Staging on f021dbf02 (2026-12-29 16:52-17:11Z): idle SIGKILL (capsule shown and cleared, follow-up
  answered by one new agent, `Agent state file modes` owner-only before and after) and a mid-reply SIGKILL
  (the turn continued once without re-running the cut-off reply). Node deleted, staging released.
- [x] Main 8ed4983ad (#3377 race shards) merged in as a58b68f86; runtime diff on this PR's files: none the
  live runs exercised (ci.yml, one admin-setting type name, docs, a doc comment). Final-head reviews on
  a58b68f86: security-auditor PASS (0 findings); validator PASS, no CRITICAL or HIGH (each new test
  reddened under `-overlay`; LOW bookkeeping fixed here).
- [x] Codex P1 on a58b68f86 (r5088959372): the plain `idle` that ends an announced return was sent once, so a
  5xx, 401 or transport error left SAM at `recovering`. `noteReturnEnded` now repeats it with
  `confirmRestart`'s backoff, statuses (`restartReportRetryable`) and bound, gives up the return's claim
  before any repeat, skips a repeat once the chat has an agent again, and records
  `agent_session.return_end_unreported` when the tries run out. Tests: `TestTheEndOfAReturnIsToldAgainUntilSAMHasIt`
  (503 once, 401 once, 410 refused, away throughout), `TestTheEndOfAReturnIsNotRepeatedOverAChatThatWasWoken`;
  reverting the retry, the host check and the bound each reddened its test. The retry branch cannot be
  arranged on a live installation without breaking SAM for others; the tests are its proof.
- [ ] Live run on the final head (coordinator, 17:41Z): a chat stopped during its return, and one put to
  sleep during it then woken and answered, both ending SAM's `recovering`; plus an idle and a mid-reply kill.
