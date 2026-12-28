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

- [ ] A VM agent restart on a rented VM brings each running chat back on its existing workspace
      (the machine-slot resume path, `internal/server/session_restart_memory.go`, is the prior art)
      or, if that cannot be done, the next prompt starts the agent again on the same workspace
      instead of failing.
- [ ] The task-liveness probe does not fail a task for a missing agent host while the node's agent
      has just restarted and can still bring the host back.
- [ ] The restarting process exits within the systemd stop timeout (no leftover `docker` child
      holding the unit for 90 seconds).
- [ ] A test drives a real agent restart with a running chat and asserts the chat answers the
      next prompt.
- [ ] Both restart kinds are covered: a clean restart (SIGTERM) and a killed process (SIGKILL), for a
      Claude chat and a Codex chat, idle and mid-reply, live on staging.

## Research Findings

- **The verdict has no grace after a restart.** `scheduled/stuck-tasks.ts` counts its 5 minutes
  (`DEFAULT_TASK_DO_MISMATCH_GRACE_MS`) from the task's `started_at`, not from the moment the host
  went missing. A task older than 5 minutes can be failed by the first sweep after the restart.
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

## Implementation Checklist

- [x] Move the task to active; fix the link in the archived proxy task
- [ ] Reproduce on staging with current `main`: SIGTERM and SIGKILL, idle and mid-reply; record what happens
- [ ] Name the leftover child that holds the stop for 90 s, from the node itself
- [ ] Send the design to the coordinator and wait for the reply before building the restore path
- [ ] Transition table for the restore (states, events, durable effects, refused operations)
- [ ] Fix the slow stop
- [ ] Build the agreed restore, the liveness bound and the start on the next prompt
- [ ] Remove anything stored for a chat when the chat or workspace ends
- [ ] Real-restart tests, each new guard removed once to see its test fail
- [ ] Docs in the same commits as behaviour changes
- [ ] Live proof on the final head (Claude and Codex), staging MP4, cleanup
