# Stopping an Instant subtask can wait for its recovery

## Problem

These stop an agent with the default options of `stopAgentSessionOnNode`, which may wake or recover an
Instant container:

- `apps/api/src/routes/mcp/orchestration-stop.ts`
- `apps/api/src/routes/mcp/orchestration-retry-stop.ts`
- `apps/api/src/durable-objects/sam-session/tools/stop-subtask.ts`
- `apps/api/src/routes/workspaces/agent-sessions.ts` (the stop button of the workspace page)

If the container is there but does not answer, the stop starts a wake that holds the container's lock.
The timeout of the stop then asks for a recovery, which waits for the same lock. In a test with short
limits there was no answer after 3 s. On an installation it can take minutes.

The chat's own stop passes `noWakeContainer` and `recoverContainerOnTimeout: false` since 2026-12-29
(`apps/api/src/routes/chat-stop.ts`). `stop_subtask` also sends a warning message first, which wakes
the container on purpose; that needs its own decision.

## Acceptance Criteria

- [ ] Each of these answers within its own limit when the container does not answer
- [ ] A live agent is still stopped
- [ ] Decided what the warning message does when the container does not answer
