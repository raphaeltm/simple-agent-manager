# An Instant restore may wait for its own lock

## Problem

Found by reading, not reproduced. When a restore starts a fresh agent, `wakeFromSnapshot`
(`apps/api/src/durable-objects/vm-agent-container.ts`) calls `containerFetch` while it holds the
lifecycle lock. If the container has stopped by then, or the container library does not see it as healthy,
the library calls `startAndWaitForPorts`. The object overrides that method and takes the same lock again,
so the restore would wait for itself, and stop and delete behind it, until the object is evicted.

## Acceptance Criteria

- [ ] A test stops the container right before that request, with the real library, and shows whether it
      hangs
- [ ] If it does, the request fails within its limit and the lock is given back
