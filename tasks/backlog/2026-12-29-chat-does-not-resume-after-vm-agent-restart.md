# A chat does not resume after its node's VM agent restarts

## Problem

When the VM agent on a rented node is stopped (SIGTERM) and systemd starts it again, the
workspace containers keep running, but the chat that was using them does not come back:

- A prompt queued after the restart is not delivered; the chat never answers it.
- A viewer connecting to the agent WebSocket gets a `SessionHost` rebuilt from SQLite
  ("SessionHost created with previous ACP session ID", `mcpServers: 0`, status idle). No coding
  agent process is started for it.
- The task then fails with "Task runtime is conclusively gone after reconciliation grace
  (`task_agent_host_stopped`)".

This happens the same way with `vmWorkspaces.rootlessDocker` on and off, so it is not caused by
the Docker-mode switch (PR #3338). It shows that a VM agent restart, for example an update or a
crash, ends every chat on the node even though its workspace is intact.

## Context

Found on staging2 on 2026-12-29 while testing PR #3338 (build b9a53e13b), GCP nodes, project
`agent-restart-lab`:

- Switch on: node 01MAZXQJNCAC4QQHWYCDSTA8K2, task 01MAZXQDRY54FT39WG79Y525FC. SIGTERM at
  03:40:22Z, restarted at 03:40:40Z. Container 347fbb900172 stayed up. The prompt queued at
  03:41:04Z was never answered.
- Switch off: node 01MAZYJZ50C0ANBMFR63M1EYYW, task 01MAZYJVB8JTHFWYD7P4NF1DDH. SIGTERM at
  03:54:06Z, restarted at 03:54:25Z. Containers stayed up. The prompt queued at 03:54:45Z was
  never answered.
- After the restart, `reportActivity` got 410 from the control plane (03:45:52Z, switch-on node).

Relevant code to trace first (rule 39): `packages/vm-agent/internal/server/session_restore_lifecycle.go`,
`session_restore_retry.go`, the durable prompt delivery path behind
`apps/api/src/services/send-chat.ts`, and the task liveness check that reports
`task_agent_host_stopped`.

## Acceptance Criteria

- [ ] Trace the path from a queued prompt to the VM agent after a restart, and name the exact
      point where it stops (log line or measured response).
- [ ] After a VM agent restart, a running chat resumes its conversation (LoadSession) and
      answers the next prompt, with its SAM tools working.
- [ ] The task is not failed with `task_agent_host_stopped` while its workspace container is
      running and the agent has come back.
- [ ] A test enters through the real restart path (a new server process over existing state),
      not by calling the restore function directly.
- [ ] Verified on staging with a real restart, with the Docker-mode switch on and off.
