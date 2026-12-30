# The first start of an Instant chat cannot be ended

## Problem

`launch()` (`apps/api/src/durable-objects/vm-agent-container.ts`) starts the container under the
lifecycle lock and passes no abort signal. If the new agent accepts connections and never answers,
the container library asks for about 530 s. Ending the chat needs the same lock, so it waits, and the
container keeps its slot.

A wake had the same fault and was fixed on 2026-12-29
(`tasks/archive/2026-12-29-instant-stop-waits-for-container-start.md`). The first start needs more than
passing the signal: an ended launch reaches the error handling in
`apps/api/src/services/instant-session.ts`, which would write `error` over the rows that the deletion
has already claimed, and tell the owner that the launch failed.

Found by review and by a test that runs the library. Not observed on an installation.

## Acceptance Criteria

- [ ] Ending a chat during its first start is answered at once and removes the container
- [ ] The rows end as deleted, not as `error`, and no launch failure is shown
- [ ] A launch that nobody ends behaves as before
