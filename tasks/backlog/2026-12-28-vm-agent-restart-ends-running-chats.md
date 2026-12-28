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
