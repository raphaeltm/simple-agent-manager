# Explicit sleep teardown is cancelled when the client disconnects

## Problem

`POST /api/projects/:id/sessions/:sessionId/sleep` (`apps/api/src/routes/chat-session-controls.ts`)
awaits `sleepWorkspaceSession()` inside the request, including `completeSleepTeardown()`
(`apps/api/src/services/session-sleep-teardown.ts`). `ensureProjectDataSleeping()` marks the chat
sleeping, which the UI shows as "Session sleeping", before the VM stop and the D1 finalization. If the
browser closes or navigates away in that gap, the Workers runtime cancels the request and the
teardown stops partway. The durable `stopping` claim is then finished by the session-sleep sweep,
about 12 minutes later. Until then the workspace keeps running and a queued wake message waits.

## Context

Found on 2026-12-10 during staging verification of PR #3102 (chat `7f64d9ec`, workspace
`01M9FFK7YZT2BBXSZA27FJEAVR`). The Playwright harness closed the browser as soon as "Session sleeping"
appeared. Logs: `snapshot_verify` succeeded at 08:08:17, the VM logged "SessionHost stopped" at
08:08:20, no teardown-phase log followed, and `session_sleep_sweep.dispatched_completed status=slept`
arrived at 08:20:58. Pre-existing: the teardown path was not changed by #3102.

## Acceptance Criteria

- [ ] Teardown after the point of no return finishes even if the client disconnects (for example,
      continue it in `ctx.waitUntil` once `stopping` is durable, or have the sweep pick up a
      `stopping` claim sooner than the full idle cadence)
- [ ] A test drives the sleep route, aborts the request after ProjectData is sleeping, and asserts the
      session reaches `sleeping` without waiting a full sweep interval
- [ ] The UI does not report "Session sleeping" before the runtime stop is committed, or labels the
      intermediate state honestly
