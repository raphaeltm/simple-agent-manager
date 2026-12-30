# A workspace without a wanted chat comes back from a VM agent restart without a status

## Problem

When the VM agent on a rented VM restarts, it registers again only the workspaces that have a
remembered chat (`ResumeRememberedSessions` in
`packages/vm-agent/internal/server/session_restart_resume.go`). A workspace whose chats were all
stopped has no remembered chat, because stopping a chat deletes its record. The same holds for a
workspace whose only running chat is not kept because its model endpoint address carries a
credential (`urlCarriesCredential` in `session_restart_memory.go`): that chat ends with the agent.
Such a runtime is then rebuilt in memory only when a request for it arrives, so until then it has
no status. The research for the restore found that such a workspace can neither be put to sleep nor
be saved.

This is older than the restore work. Before it, every chat ended with the agent; the restore does
not make this case worse.

## Context

Found by the task-completion validator (M5) on the restore branch
`sam/vm-agent-restart-rented-4jmz8h`, task `tasks/active/2026-12-28-vm-agent-restart-ends-running-chats.md`.

## Acceptance Criteria

- [ ] After an agent restart, every workspace the VM still holds (metadata present, not evicted, not
      being deleted) is registered with the status it had, without starting a coding agent
- [ ] A sleep request for such a workspace succeeds after a restart (test through the real handler)
- [ ] A workspace that was stopped before the restart stays stopped
- [ ] A real-restart test for a workspace whose only chat was stopped
