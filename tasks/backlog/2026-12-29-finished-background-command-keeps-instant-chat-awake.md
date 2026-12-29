# A background command that finishes inside its turn keeps an Instant chat awake

## Problem

When Claude Code starts a command in the background and the command finishes before the same turn
ends, the chat stays marked as working after the turn. The Instant container then does not go to
sleep at its idle timeout. It stays up, and is paid for, until a limit ends the mark.

## Context

Seen on staging2 on 2026-12-29 while testing PR #3348, which does not change any file named here. A
chat ran a two-minute script in the background and waited for it in the same turn. The turn ended at
09:15:47Z. The last activity report said `idle` with `runtimeWorkState: settling`, and none said
`inactive`. No `vm_agent_container_active_work_ended` followed, and the container was still running
484 s later. staging2's idle timeout is one minute. A chat on the same build that ran no background
command slept at that timeout.

Cause, from reading the code:

- `applyClaudeHarnessLifecycle` (`packages/vm-agent/internal/acp/session_host_harness_work.go`) goes
  to `settling` when the last background task ends. Only a later `result` message with origin
  `task-notification` makes it `inactive`. When the task ends inside the turn that started it, that
  message does not come.
- The control plane treats `settling` as work that keeps the runtime active
  (`apps/api/src/services/acp-activity-callback-handler.ts`), so the container's own active-work mark
  is not ended (`apps/api/src/durable-objects/vm-agent-container-active-work.ts`).
- That mark is renewed until its deadline, two hours by default
  (`DEFAULT_CF_CONTAINER_ACTIVE_WORK_MAX_MS`).

## Acceptance criteria

- [ ] A chat whose background command ended inside the turn sleeps at its idle timeout, or after one
      settling lease at most.
- [ ] Control: a chat whose background command is still running after the turn stays awake.
- [ ] Control: the completion turn Claude Code starts by itself after a task ends is not cut off.
- [ ] A test drives the real message order of a task that ends inside its turn.
