# Comment idempotency conflicts return 500 instead of 409

## Problem

When a client reuses a comment `clientMutationId` with different content, the comment routes should return `409`. They return `500`.

`rethrowCommentError` (`apps/api/src/lib/comment-http.ts`) recognises `CommentIdempotencyConflictError` by `instanceof`, `code` or `name`. None of these survive the ProjectData Durable Object RPC. The caller receives a plain `Error` with `name` `"Error"` and no `code`, and the class name is folded into the message: `"CommentIdempotencyConflictError: clientMutationId already belongs to a different comment mutation"`. The mapper falls through and rethrows the raw error, so `app.onError` answers `500`.

Not-found errors are unaffected. They cross with their plain message (`"Message not found"`), and `isSerializedCommentNotFoundError` maps them to `404` (checked the same way, below).

## Context

- Found by the staging probe for PR #2381 on 2026-10-20 at 01:22 UTC. `POST /api/projects/:id/sessions/:sessionId/comments` was sent a second time with the same `clientMutationId` and a different `mentions` list, and returned `500`.
- Reproduced locally in the Workers runtime: calling `projectDataService.createCommentThread` twice with the same `clientMutationId` and a different `body` gives the error shape above, and `rethrowCommentError` does not map it.
- Pre-existing. The error classes and the mapper are unchanged since #1882/#1897. PR #2381 only added mentions to the fingerprint, which is one more way to produce a conflicting replay. A different `body` already produced one.
- Normal clients do not hit this path, because the web app sends a new `clientMutationId` for every mutation and replays identical content.

## Acceptance Criteria

- [x] A conflicting replay through the real comment route returns `409`. Test it in `apps/api/tests/workers/`, through the real DO RPC, not by throwing the class in-process (`.claude/rules/63`, RPC fidelity).
- [x] `CommentValidationError` and `CommentLimitExceededError` are checked across the RPC the same way and map to `400`/`422`.
- [x] Library-file comment routes and the MCP comment tools (`mapCommentError` in `apps/api/src/routes/mcp/comment-tool-helpers.ts`) are checked for the same gap.
- [x] The new test fails against the current mapper and passes with the fix (record which test went red).

## Implementation

- Extended the existing `normalizeProjectDataCommentRpcError` in the ProjectData client to restore conflict/limit errors (and library-file not-found). Keeps the established wire ABI: one narrowly matched normalization boundary returns typed errors to all consumers, rather than adding message matching to HTTP/MCP routes or a parallel RPC result envelope.
- Added shared `CommentError` union / `isCommentError` for MCP mapping; message and library tools both classify expected domain rejections as invalid params. Their public create tools do not accept mutation IDs, so conflicts are exercised through HTTP create/reply/status mutations and client unit controls.
- No extra queries, storage changes, migrations, limits, or dependencies. Existing shared HTTP mapper handles the restored classes.

## Regression proof

`apps/api/tests/workers/comment-rpc-errors.test.ts` went red before the fix: 5 failed, 3 passed. Both `identical replay is idempotent and conflicting replay returns 409 through RPC` cases received 500 rather than 409. Both `DO thread limit maps to HTTP 422 and MCP invalid params` cases received 500 rather than 422. MCP message not-found returned -32603 rather than -32602. Validation and successful/idempotent controls passed. Expanded green run: 13 tests passed; final coverage also includes MCP success controls.

The fixture calls the combined real worker with a signed session cookie, real D1 and ProjectData DO RPC. It never substitutes thrown error classes or comment operations. Only DO configuration is lowered to reach validation/limit branches cheaply.

## Post-mortem

What broke: conflicting comment replays and limit rejections became server errors. Root cause: custom error identity was lost in DO serialization, and the existing shared client normalization omitted these two classes. MCP also only recognized its service-layer errors, ignoring restored storage domain errors. This predates mentions fingerprinting (PR #2381); the typed mappers originated in #1882/#1897.

Class: runtime-boundary error identity loss hidden by richer in-process mocks. Previous tests threw custom classes directly, bypassing the failing RPC boundary. Process protection: the new Workers-runtime route regression exercises the real boundary as already required by rules 62/63; no additional standing guidance needed.

## Release verification

Production changes only through an owner-approved installation-service update to a release. Never run Deploy Production. After the next approved release containing this PR, verify health/version and observe normal comment use; retain the full replay/error lifecycle tests on staging. To verify the API contract after that release when explicitly testing outside production: POST once (201), replay the identical payload/key (200, same thread/version), then change only body or mentions with that key (409); repeat for library-file comments. No VMs needed.
