# Recover unsent VM reporter rows across warm session switches

> **Reconciliation 2026-10-12:** Nothing shipped this week; pointer correction only. #2224
> (`4f223d6fa`, before the last run) moved the code: in
> `packages/vm-agent/internal/messagereport/reporter.go`, `SetSessionID` now starts at `:182` (was
> `:165`) and the delete is at `:202` (was `:185`). Still open: everything below.

> **Reconciliation 2026-09-30:** still open (`reporter.go:165,185` still deletes the old session's
> rows). This is the focused fix for hypothesis B1 in
> `tasks/backlog/2026-03-07-research-chat-truncation-causes.md`.

## Evidence

`Reporter.SetSessionID` (`packages/vm-agent/internal/messagereport/reporter.go`) deletes the previous session's outbox rows when a reused workspace is linked to a new chat session. It has to: the callback route rejects a message for any session other than the workspace's current `chatSessionId` with `400 Session mismatch` (`rejectMessageSessionMismatch` in `apps/api/src/routes/workspaces/runtime.ts`), so those rows can no longer be delivered and would otherwise occupy the bounded outbox.

The loss window is whatever the old session enqueued after its last successful flush (one `MSG_BATCH_MAX_WAIT` in the normal case, longer while the control plane is unreachable). This is pre-existing and separate from the transcript-boundary/payload fix, which binds every request to its rows' stored session and sends one session per request, so a leftover row can no longer sink a batch of the current session's messages.

## Reproduction

1. Point a reporter at a control plane that stalls (`MSG_BATCH_MAX_WAIT` elapses without a 200).
2. Enqueue messages for session A.
3. Link the workspace to session B (the API now rejects writes for A) and call `SetSessionID("B")`.
4. Session A's unsent rows are deleted and logged as `cleared stale outbox messages on session switch`; they never reach ProjectData.

## Desired behavior

Before relinking or recycling a warm node, drain the old session while its callback identity is valid. If delivery cannot complete, durably quarantine the original rows with an observable recovery/export path and an explicit capacity policy. Verify old-session and new-session messages remain correctly attributed under concurrent enqueue, restart, and callback rejection.

## Implementation plan (2026-12-15)

- [x] Trace warm relink and producer attribution. `task-runner/session-linking.ts:ensureSessionLinked` is the old-to-new binding writer; new workspace allocation and same-session recovery do not replace a conversation.
- [x] Add bounded pre-relink reporter drain and preserve original rows in-place with additive quarantine columns; refuse handoff at configured quarantine capacity.
- [x] Bind each SessionHost adapter to its chat identity; quarantine late output instead of relabeling it.
- [x] Quarantine non-current rows before restart starts delivery; preserve callback mismatch/204 originals.
- [x] Add authenticated, paginated quarantine export and document recovery/capacity semantics.
- [x] Wire VM prepare handoff before API binding CAS; retain strict API session mismatch rejection.
- [x] Regression and cross-boundary contract tests; prove each new guard discriminating.
- [x] Full validation and local specialist review.
- [ ] Fresh-VM staging chat, in-flight warm switch, ProjectData completeness.
- [ ] Archive task/update research B1 in PR; merge after gates, production deploy health/version smoke.

Data flow: `session_host_config.go:sessionHostGatewayConfig` binds producer chat ID → `server_message_reporter.go:messageReporterAdapter.Enqueue` → `Reporter.EnqueueForSession` → SQLite outbox → `ensureSessionLinked` invokes VM `/message-session` before D1 binding changes → `Reporter.SwitchSession`/`SetSessionID` drains old callback → `/api/workspaces/:id/messages` enforces old current binding → ProjectData. Original undelivered rows retain IDs, sequence, timestamps, content, metadata and origin in SQLite quarantine. No new dependency; additive migration.

## Automated verification and review

- API/security, Go specialist and completion/test reviews passed after fixing their findings.
- Real Worker callback/ProjectData handoff suite: 24 passing tests; owner export through real session auth/D1: 6 passing tests.
- Go regressions cover timer-owned and per-row stalled delivery, terminal and credential rejection, capacity refusal, actual authenticated VM routes, idempotency/conflict, and old-tab reattachment after restart. The reporter records immutable producer/chat bindings before switching, including tabs with no live host.
- Nineteen Go discrimination controls (including the original delete-on-switch behavior) and four API controls were individually reverted and observed red, then restored. Full automated suite passed; live staging and release gates remain pending in PR #3135.
- Root lint (23 tasks), typecheck (38), build (19), full tests (41 with concurrency 2), and full Go tests passed. Initial installer timeout failures passed on isolated and full reduced-concurrency reruns. Reporter race tests and context-budget check passed.
- Final Go, Cloudflare/security, completion/test, documentation, environment and constitution reviews all passed.
- Archived during `/do` Phase 4 as required by the workflow; staging and production completion are tracked in PR #3135 and remain merge-blocking.
- Global staging D1 preflight found zero live nodes at 2026-12-15 06:49:59 UTC; workload sign-in works. Fresh VM staging verification remains pending.
