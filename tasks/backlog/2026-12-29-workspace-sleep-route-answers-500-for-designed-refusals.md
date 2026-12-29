# The workspace sleep route answers 500 for designed refusals

## Problem

`POST /api/workspaces/:id/sleep` (`apps/api/src/routes/workspaces/lifecycle.ts`) maps only safe
deferrals (`isSafeSleepDeferral`) to 409. A `SessionSleepError`, for example while a save still runs
or when the sleep was cancelled by newer use, becomes a 500 and is recorded as an error. The chat's
sleep route (`apps/api/src/routes/chat-session-controls.ts`) answers these with 409 or 422 and a
message.

Found on 2026-12-29 while fixing sleep right after an answer. The web app's Sleep button uses the
chat route.

## Acceptance Criteria

- [ ] Both routes answer a `SessionSleepError` the same way, through one shared mapping
- [ ] A route test covers it; an unrelated thrown error still answers 500
