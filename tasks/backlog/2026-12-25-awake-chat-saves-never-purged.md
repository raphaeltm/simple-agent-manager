# Saves of chats that ended while awake are never deleted

## Problem

A sleep save stays in R2 forever when its chat ends after waking and before sleeping again.

- The purge (`apps/api/src/scheduled/session-snapshot-purge.ts`) only selects rows with
  `sleeping_at IS NOT NULL`, and a wake clears that field.
- `deleteSessionSnapshotState` (`apps/api/src/services/session-snapshot-persistence.ts`) is called when a
  workspace is deleted, with the identity of the workspace that made the save. After a VM wake the chat
  runs in another workspace, so the row does not match and nothing is deleted.

## Context

Found on 2026-12-25 while building kept saves (PR #3284). It existed before that PR, which does not change
it. Read-only production count of rows that expired more than a day ago, still point at saved objects and
have no `sleeping_at`: 174 (147 VM, 27 Instant), all with a deleted or missing workspace, the oldest
expired on 2026-08-13. At the average save size of about 34 MiB that is about 6 GiB.

## Acceptance criteria

- [ ] An expired save whose chat has no live workspace is purged, whether or not `sleeping_at` is set
- [ ] A save of a chat that is awake, waking or can still wake is never purged, with a test for each
- [ ] The first run handles the existing backlog within the purge's batch limit
- [ ] Kept saves (`session_snapshot_kept_saves`) still protect their objects
