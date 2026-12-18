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
- [x] Fresh-VM staging chat and sleep/wake restore, ProjectData completeness. Coordinator amended live A→B criterion because no sanctioned trigger exists on main; the actual SetSessionID stalled-delivery and API contract tests prove A→B.
- [x] Archive task/update research B1 in PR.
- [ ] Merge after CI gates; monitor production deploy and health/version smoke (tracked in PR #3135).

Data flow: `session_host_config.go:sessionHostGatewayConfig` binds producer chat ID → `server_message_reporter.go:messageReporterAdapter.Enqueue` → `Reporter.EnqueueForSession` → SQLite outbox → `ensureSessionLinked` invokes VM `/message-session` before D1 binding changes → `Reporter.SwitchSession`/`SetSessionID` drains old callback → `/api/workspaces/:id/messages` enforces old current binding → ProjectData. Original undelivered rows retain IDs, sequence, timestamps, content, metadata and origin in SQLite quarantine. No new dependency; additive migration.

## Automated verification and review

- API/security, Go specialist and completion/test reviews passed after fixing their findings.
- Real Worker callback/ProjectData handoff suite: 24 passing tests; owner export through real session auth/D1: 6 passing tests.
- Go regressions cover timer-owned and per-row stalled delivery, terminal and credential rejection, capacity refusal, actual authenticated VM routes, idempotency/conflict, and old-tab reattachment after restart. The reporter records immutable producer/chat bindings before switching, including tabs with no live host.
- Nineteen Go discrimination controls (including the original delete-on-switch behavior) and four API controls were individually reverted and observed red, then restored. Full automated suite and live staging passed; release gates are tracked in PR #3135.
- Root lint (23 tasks), typecheck (38), build (19), full tests (41 with concurrency 2), and full Go tests passed. Initial installer timeout failures passed on isolated and full reduced-concurrency reruns. Reporter race tests and context-budget check passed.
- Final Go, Cloudflare/security, completion/test, documentation, environment and constitution reviews all passed.
- Archived during `/do` Phase 4 as required by the workflow; staging evidence is recorded below; CI and production completion are tracked in PR #3135.
## Staging verification (2026-12-15)

- Staging2 global D1 confirmed zero live nodes after deleting the old sleeping node via its owner API, before deployment. Installation service job `f3b6dff191071f46695ba6a3031bd9c3` completed at 07:39:20 UTC, commit `c6d6e8ba11147c7d8c1bf5421411f6ef185b6859`.
- Standard smoke: 12 passed, 1 opt-in audit skipped. Additional Playwright dashboard/projects/settings and live chat navigation passed with no uncaught page errors.
- Fresh VM `01M9WAC6K5QQMW1HHZSCDGK3E8` reported release `3c738d7b40021693a3ee44d23622e72e0b21e1b3` and heartbeat at 07:45:20 UTC. Real Claude Code conversation `9479295e-2fc1-4fab-9ee5-5ff2474fbaa4` in project `01M9WABTJM4WYR4JNBJ1XJVDX9` persisted BEGIN/DONE, all ten numbered shell output lines, and 15 correctly attributed rows. Quarantine was empty.
- Sleep completed with a snapshot; normal queued follow-up woke the conversation on the same warm VM into restored workspace `01M9WAQ0SM7V3RPWCKKM8R4PYT`. The restored agent produced RESTORED and recalled the first/last numbered lines. All 15 originals were byte-for-byte unchanged among 23 unique, correctly attributed ProjectData rows; quarantine remained empty.
- Main has no sanctioned public operation that replaces an already-linked workspace's chat: recovery and reserved-allocation writers require null/same-session bindings; public agent-session creation uses the workspace's current chat. The coordinator explicitly replaced live A→B with the real chat/restore checks above plus the stalled real SetSessionID and Worker callback/ProjectData contract tests. No direct D1 mutation or fabricated internal relink was used.
- Release/production health and version verification remains a PR workflow gate; no production provisioning test is authorized.

- Test VM and project were deleted through owner APIs after verification; global staging2 D1 confirmed zero live nodes at 07:52 UTC.
