# VM agent: recognise SAM's own answers in the workspace refusal classifiers

Follow-up to #3303 (error reporter) and #3305 (node callbacks). SAM task
`01MAVMBPXN0ET6E38K7NKYQ4KY`, dispatched by `01MAT689Y04HJPDHQ1PPS3RB9H`.

## Problem

Three VM-agent loops decided "the control plane refused this" from the status
code alone:

1. Workspace callback-token renewal
   (`internal/server/workspace_callback_token_renewal.go:classifyWorkspaceTokenRenewal`)
   latched a workspace credential as rejected on any 4xx other than 429.
2. The sam-mcp token exchange
   (`internal/server/workspace_mcp_token_rotation.go:classifySamMcpTokenRotation`)
   stopped rotating on any 4xx other than 408/429.
3. Workspace message delivery (`internal/messagereport/sender.go:handleBatchResponse`,
   `session_switch.go`) held rows on any 401, stopped the session on any
   403/404/410, marked the message limit on any 409 and dropped rows on any 400.

An answer from something in front of SAM (an edge challenge page, a proxy error,
an empty 401) therefore had the same effect as SAM's own refusal.

Condition: SAM refused this request. Signal used before: the status code. They
diverge whenever an intermediary answers with a 4xx (rule 74).

## Research

- SAM's AppError contract: `{error: CODE, message}` as `application/json`
  (`packages/worker-core` error factories). 400 `BAD_REQUEST`, 401
  `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 410 `GONE`. The messages
  route answers 409 with `SESSION_MESSAGE_LIMIT_EXCEEDED`
  (`apps/api/src/routes/workspaces/runtime-message-helpers.ts`).
- The renewal route answers a refused _node_ credential with
  `NODE_CALLBACK_UNAUTHORIZED`/`NODE_CALLBACK_FORBIDDEN`; those were already
  retried and stay retried.
- `callbackresponse.IsSAMRejection` is the shared recognition from #3303/#3305.
  Node identity callers stop node-wide reporting on it for any status >= 300,
  so its code set must not widen (rule 67). A separate request-refusal code
  set is added beside it in the same file.
- A body longer than the read limit must never count as SAM's (a valid JSON
  prefix of a larger page).
- Coordination: task `01MAVEV77R0N29HVDES5TD332Y` owns PR #3307 and a renewal
  ticker PR; it agreed this task owns `classifySamMcpTokenRotation` and the body
  read in `requestSamMcpTokenRotation`.

## Checklist

- [x] `callbackresponse.ReadAnswer` returns the bounded body and whether it is a
      SAM refusal (400/401/403/404/409/410 contract, complete body only);
      `IsSAMRejection` unchanged
- [x] Renewal: only a SAM refusal latches the credential; any other answer is
      transient and retried on the existing back-off
- [x] sam-mcp exchange: only a SAM refusal stops; any other answer is treated
      like a 5xx within the bounded attempts
- [x] Message delivery (batch, per-row fallback, session-switch drain): only a
      SAM refusal takes its scoped stop; any other answer keeps rows queued
- [x] Per-row fallback (after SAM refused a batch): a row with no SAM verdict
      returns `rowTransientError`, and the batch is retried with the same
      back-off as any transient batch answer (review finding)
- [x] Classification reads up to 16 KiB independent of `MSG_RESPONSE_MAX_BYTES`
      (review finding)
- [x] Merged main after #3307; its exchange refusals are AppError bodies and
      its 503 "replacement not yet visible" is retried (test added)
- [x] Bodies of unrecognised answers are not logged
- [x] Paired tests through the real renewal pass, exchange call and reporter
      loops: intermediary answers retry, SAM refusals keep their scoped stop
- [x] Every guard removed once and its test seen red
- [x] Docs: `apps/www/src/content/docs/docs/reference/vm-agent.md` "Callback failures"
- [ ] Staging: fresh VM chat works end to end; renewal and exchange succeed; a
      genuine refusal still stops

## Throughput and worst case (rule 81)

- Messages: retry back-off 1 s doubling to 30 s (+ up to 50% jitter) within a
  5 min flush; the 2 s batch ticker starts the next flush, so rows wait at most
  about 45 s between attempts, inside the 180 s heartbeat staleness window, and
  are retried for as long as the outbox (10,000 rows) holds them.
- Renewal: due at half the token lifetime (12 h for a 24 h token); back-off 1,
  2, 4, 8, 16 min then every 30 min, about 23 attempts before expiry.
- sam-mcp exchange: 3 attempts, 1 s doubling, 10 s per request, 1 min budget.
  After that the session keeps its current token, as after a 5xx. Retrying the
  exchange later is the renewal ticker's job (task `01MAVEV77R0N29HVDES5TD332Y`).

## Runtimes (rule 61)

- Rented VM: all three paths.
- Own machine: all three; renewal goes through the machine broker.
- Instant: message delivery applies; renewal is refused by the control plane
  for Instant with SAM's 403, which still stops.
- Deployment server: no workspaces, none of the three paths run.

## Acceptance criteria

- [x] An HTML 403, unrelated JSON 403, empty 401 and similar never latch a
      credential, stop rotation or drop/quarantine messages on the batch and
      per-row paths (tests). A session-switch drain keeps undelivered rows in
      quarantine on any failed attempt, as before; tracked in
      `tasks/backlog/2026-12-27-vm-agent-remaining-status-only-answer-handling.md`
- [x] SAM's own refusals keep their scoped stop (tests)
- [x] Lost-response and credential-generation fences unchanged (existing tests)
- [ ] Live proof on staging
