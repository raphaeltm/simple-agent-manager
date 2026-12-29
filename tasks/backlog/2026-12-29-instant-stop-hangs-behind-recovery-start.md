# Stopping an Instant chat hangs while its unresponsive container is being recovered

## Problem

When an Instant container is alive but too busy to answer, a timed-out request starts recovery
(see `2026-07-21-instant-container-request-timeout-cancellation.md`). From then on the user cannot
stop or delete the chat for minutes: the request gets no answer at all.

## Context

Seen on staging2 on 2026-12-29 while testing PR #3348. A test script had starved two containers of
CPU or disk. For both chats:

- `vm_agent_container_recovery_started` was logged with cause `request_timeout`.
- `POST .../sessions/:id/stop` returned nothing within 300 seconds, twice.
- `DELETE /api/workspaces/:id` returned nothing within 90 seconds, then the workspaces moved to
  `stopping` and were `deleted` about 20 minutes after recovery started.
- One container logged `vm_agent_container_recovery_launch_failed` (`AbortError`) nearly nine
  minutes after recovery started.

Likely mechanism, from reading `apps/api/src/durable-objects/vm-agent-container.ts`, not yet proven
by a test: `wakeFromSnapshot()` awaits `startRuntime()` inside `withLifecycleLock()`, and
`stopForUser()` / `destroyForUser()` need the same lock, so an explicit stop waits for the whole
start attempt. PR #3348 changes only later steps of recovery.

## Acceptance criteria

- [ ] A test with a container that never becomes ready shows stop and delete finishing within a
      stated time while recovery is starting it.
- [ ] An explicit stop ends the recovery attempt; nothing restarts the container afterwards.
- [ ] The normal wake path still cannot be interleaved with a stop.
