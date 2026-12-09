# Malformed chat session id: comments API returns 500, session detail URL is built unencoded

## Problem

Opening a project chat URL whose session id contains reserved characters, for example
`/projects/<projectId>/chat/not%20a%2Fsession`, produces:

- `GET /api/projects/<projectId>/sessions/not%20a%2Fsession/comments?anchorKind=message` → **HTTP 500**
  (repeated on every retry). A malformed or unknown session id should be a 4xx (404 or 400), not a
  server fault.
- The session detail request is built without encoding the id:
  `GET /api/projects/<projectId>/sessions/not%20a/session?toolReplace=…` (the `%2F` became a real `/`),
  while `comments`, `interactions` and `links` encode it (`apps/web/src/lib/api/comments.ts:158`
  uses `encodeURIComponent`). The detail call therefore targets a different route shape.
- The page shows only the API's raw text ("Endpoint not found") with no way back to the chat list.

## Context

Found 2026-12-09 by frontend dependency task `01M9C2AH4AQAP8QDAN9JEZMZRZ` while verifying Dependabot
PR #3083 (react-router 8.5.3) on primary staging. The browser sends byte-identical requests on `main`
(react-router 8.5.1, compared locally against a production build), so this predates that PR. Real
session ids are UUIDs, so users reach this only through a hand-edited or corrupted link.

## Acceptance Criteria

- [ ] The comments endpoint answers a malformed or unknown session id with a 4xx and the standard error
      body, never 500; a test drives the real route with such an id.
- [ ] Every client call that puts a session id in a path encodes it the same way (find the detail
      fetch that does not), with a test asserting the encoded URL.
- [ ] The missing/invalid session view offers a clear way back to the project's chats
      (also seen for a plain 404 "Session not found"), checked at 375px and 1280px.
