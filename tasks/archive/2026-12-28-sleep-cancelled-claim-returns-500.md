# Sleep route returns 500 when a sleep claim is cancelled before teardown

Idea: `01MAXT4BZ6WR7BMZGYC56W2KDM`

## Problem

`POST /api/projects/:id/sessions/:sessionId/sleep` returns `500 INTERNAL_ERROR` when
`beginSessionSnapshotStopping` loses its claim (`apps/api/src/services/session-sleep-execution.ts`
throws `Workspace sleep claim was cancelled before teardown`). The route in
`apps/api/src/routes/chat-session-controls.ts` maps `SessionSleepError` kinds and
`isSafeSleepDeferral` to 409, but this plain `Error` falls through to `app.onError`. A designed
outcome becomes a 500 and is recorded in `platform_errors` at error level.

The container runtime has the same shape: `apps/api/src/durable-objects/vm-agent-container.ts`
throws `Container sleep claim was cancelled before teardown`.

## Context

Seen on staging (sammy.party) on 2026-12-28 at 07:43:52Z during PR #3329's live proof (requestId
`73fcfe86-7a94-4d18-b002-7c43bb3b2d20`). The sleep was requested right after the agent's previous
turn answered, so the turn was probably still finishing. A retry 20 s later succeeded. The same
chat earlier returned the designed 409 `hibernate_timeout` once. Not caused by #3329.

## Acceptance Criteria

- [x] A cancelled sleep claim reaches the route as a typed outcome (a `SessionSleepError` kind or a
      safe deferral) and returns 409 with a retry message, for both VM and Instant runtimes
- [x] It is not recorded as an error-level platform error
- [x] A route test goes through the real handler with the production `app.onError`, and is shown
      red without the classification; an unrelated thrown error still returns 500

## Outcome

Fixed together with `2026-12-26-sleep-button-refused-during-checkpoint.md`, which shares its cause.
The explicit sleep of both runtimes goes through `session-sleep-execution.ts`. The twin message in
`vm-agent-container.ts` belongs to the idle path: it is caught there and never reaches a route.
