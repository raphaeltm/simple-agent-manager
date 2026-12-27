# A stopped chat can show as active again when its first load answers late

## Problem

When a chat page opens from the cache, it refreshes the chat from the server. If the chat stops
while that refresh is under way, and the refresh answers after the read that follows the stop, the
older answer puts the chat back to "active" (`useSessionLifecycle.ts`, the effect that copies
`transcript.detail.session` into the session). It needs two answers to arrive out of order, so it
is rare. It probably corrects itself: an active chat opens its socket again, and the first
catch-up reads "stopped" (from reading `useChatWebSocket.ts`, not run). The reads that follow a pushed status are fenced (`useSessionStatusPush`); the first load
is not.

## Context

Found on 2026-12-27 by the review of the flaky-test fix for
`session-socket-subscribe-gap.test.ts`. A temporary test reproduced it. It is older than that fix.

## Acceptance Criteria

- [ ] A first load that started before a stop, and answers after it, leaves the chat stopped
- [ ] A test controls the order of the two answers and fails without the fix
- [ ] A chat woken again after the stop still shows as active
