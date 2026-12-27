# Instant chats sleep after 15 minutes, not after the documented hour

## Problem

`guides/instant-sessions.md` says that Instant uses its own one-hour idle window
(`CF_CONTAINER_SLEEP_AFTER`). On staging, Instant chats went to sleep about 15 minutes after their
last turn, like VM chats.

## Context

Seen on 2026-12-26 during the staging test of PR #3288. The code is the same on `main`:

- `checkAutomaticSessionSleepEligibility()` (`apps/api/src/services/session-sleep-eligibility.ts`)
  uses `SESSION_SLEEP_AFTER_MS` (15 minutes) for every runtime.
- `reconcileUnscheduledSessionSleeps()`
  (`apps/api/src/scheduled/session-sleep-intent-reconciliation.ts`) also queues awake Instant chats,
  with no delay, and leaves the deadline to that check.
- Only `scheduleSessionSnapshotSleep()` knows the container's window (`containerSleepAfterMs()`).

So the sweep always reaches an Instant chat before the container's own idle handler does. Nothing is
lost: the chat is saved and wakes normally.

## Acceptance Criteria

- [ ] Decide which idle time Instant should have (one hour costs more; 15 minutes means more wakes)
- [ ] The eligibility check and the docs agree with that decision
- [ ] A test drives the sweep with an Instant chat that has been idle between the two limits
