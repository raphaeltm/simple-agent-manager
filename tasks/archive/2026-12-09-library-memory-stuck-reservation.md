# Library memory: a stranded reservation refused every MCP upload for 45 minutes

## Problem

In production on 2026-12-09, from about 20:57Z to 21:40Z, every `upload_to_library` call from one chat
(task 01M9E8PRMNYHG4CGD1HJZ3HHDV, workspace 01M9E8PYR1PAYQHP3ETYFJAEXN) returned HTTP 429
"Another Library transfer is in progress. Please retry shortly." Files were 7-10 KB, and nothing else in
that chat was transferring. At 21:40Z the same call succeeded with no change on our side.

## Evidence (production Workers Observability, colo CDG)

- 21:04Z: another agent's `replace_library_file` got the same 429. So it hit other chats too.
- Both refused callers reserve with **no size**, so `libraryMemoryReservation(undefined)` asks for the
  whole 50 MiB budget (`apps/api/src/services/library-memory.ts`).
- Browser `GET /library/:id/preview` requests in the same colo kept succeeding during the window
  (for example 21:26:14Z, outcome ok). Previews reserve their stored size.
- Together: a **small** reservation was stranded in an isolate. It refused only whole-budget callers until
  the isolate was recycled.
- Many preview requests ended with Workers outcome `canceled`: ten between 21:00:06Z and 21:00:12Z, two at
  21:23:41Z. That is the browser aborting them.
- Unproven: which request stranded the first reservation before 20:57Z. Logs are sampled, and nothing
  recorded reservation holders.

## Root cause

1. A reservation is released only by code that runs inside the request that took it: `finally`, stream
   `cancel`/`pull`, `setTimeout`. If that request is canceled or never settles (a load whose promise
   never resolves, a consumer that hangs), the release can never run. The module-scoped counter in that
   isolate is then short until the isolate is recycled. There was no backstop.
2. The MCP upload, the MCP replace and debug-package capture reserved with no size. So **any** stranded
   byte refused them, however small the file.
3. The refusal named neither a holder, a size nor an age. Nothing could prove the cause, and the message
   blamed "another transfer".

## Plan / checklist

- [x] Reservation registry, replacing the bare counter: holder, bytes, acquiredAt and maxHoldMs per
      reservation. Expired reservations are pruned lazily at acquire time, with a structured warning log.
      Release is idempotent, and a late release after expiry is a no-op.
- [x] Each caller states its hold budget from its own configured timeouts (`libraryMemoryHoldBudget`).
      Debug-package capture uses `DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS`.
- [x] Refusal: a structured `library_memory.refused` log (requested, reserved, holders with bytes and age),
      and a 429 message that says what holds the capacity.
- [x] MCP `upload_to_library` and `replace_library_file`: reserve the workspace file's declared
      Content-Length once headers arrive (`withWorkspaceFileDownload`). Enforce the actual bytes against
      that reservation. A missing Content-Length still reserves the whole budget.
- [x] Debug-package capture: reserve the declared Content-Length when it is valid and within the cap, and
      read at most the declared bytes.
- [x] Tests through the real MCP entry point:
  - a stranded small preview/download reservation does not block a small MCP upload (fails pre-fix)
  - a stranded reservation older than its hold budget no longer blocks a whole-budget caller (fails pre-fix)
  - control: genuine 50 MiB contention still refuses
  - control: an unexpired large holder still refuses
  - a late release after expiry does not double-count
  - a body larger than its declared length is refused
- [x] Docs: update the memory/transfer behaviour notes, if any public docs mention the 429.
      `reference/configuration.md` (Library memory budget) and `guides/admin-settings.md`.

### Review follow-ups (Phase 5)

- [x] Workspace read is streamed with a cap at the reservation, so a body longer than its declared
      length is never fully buffered (task validator and Cloudflare reviewer). Test: "stops reading a
      workspace body as soon as it passes its declared length" (counts pulls).
- [x] Workspace downloads send `Accept-Encoding: identity`. A shared `declaredBodyBytes()` parses
      Content-Length strictly and ignores encoded bodies (Cloudflare reviewer). Tests: gzip and empty or
      non-decimal lengths fall back to the whole budget.
- [x] A debug package that overruns its declared length raises an error instead of reporting
      `too_large` against the cap (Cloudflare reviewer).
- [x] Added tests for the MCP download hold budget (expiry at 2 × (download + transfer)), for a missing
      file refused before reserving, and for the exact "File too large" reason.

### Test map

- Stranded small download does not block a small MCP upload or replace: `library-memory-stranded-reservation.test.ts`.
- Expiry after the hold budget, logged: the same file, for MCP upload, MCP download and the default backstop.
- 50 MiB contention still refused: "still refuses genuine contention".
- Late release after expiry is a no-op: `library-memory.test.ts`.
- Body larger than declared: the workspace "liar" and "stops reading" tests, and the debug "longer than declared" test.

## Throughput and worst case (rule 81)

There is no count bound. The backstop is time-based. With default timeouts:
- A download or preview holds for at most 2 × (60 s load + 60 s egress), about 4 min.
- A browser upload holds for at most 2 × 120 s ingress.
- An MCP upload or replace holds for at most 2 × (60 s VM read + 60 s VM transfer).
- A debug package holds for at most 10 min.

So a stranded reservation blocks callers for at most its own budget, not until the isolate is recycled.
And a small stranded reservation never blocks a small upload at all.

## Acceptance criteria

- A small MCP upload succeeds while a small download or preview reservation is stranded in the same isolate.
- A stranded reservation stops blocking once it is older than its hold budget, and the expiry is logged.
- A real 50 MiB overlap is still refused, and the message names the holder.
- Refusal logs carry holder, bytes and age.
