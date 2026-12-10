# Debugging agent: keep full run traces (Part A of idea 01M9EB7X13ZS01R7GF2G2V3G42)

## Problem
SAM's Cloudflare-hosted debugging agent keeps only the final diagnosis text. The inline triage
driver (`runDebugDiagnosis`, `apps/api/src/services/debug-agent-runs.ts`) holds `messages` in memory
and throws before writing anything on failure; the DiagnosisRunner DO
(`apps/api/src/durable-objects/diagnosis-runner.ts`) holds `state.messages` in DO storage but never
exports them. No run can be replayed or compared across models.

## Research findings
- Tool results are already redacted at capture: `executeTool` → `boundedResult` runs
  `redactSensitiveData` before stringifying (`debug-agent-tools.ts`). Assistant content and
  tool-call arguments are not redacted before entering `messages`.
- `redactSensitiveData` (`observability-cf-support.ts`) is recursive and key-anchored (`^token$`,
  `^user[-_]?id$` ...), so trace field names must avoid those exact keys.
- Closest precedent: black box node log captures — JSON in `env.R2` under a dedicated prefix, D1 index
  row, purged daily in `scheduled/operations-telemetry-retention.ts` (`0 3 * * *`, bounded batches,
  isolated per store). `env.R2` is the private platform bucket used for diagnostic artifacts;
  `PROJECT_DATA_ARCHIVE_R2` is the ProjectData archive with its own semantics — not used.
- Admin-editable retention: `OPERATIONS_TELEMETRY_DEFAULTS` feeds the admin settings registry
  (`admin-settings-operations-telemetry-definitions.ts`) and `resolveOperationsTelemetrySetting`
  never throws.
- DO terminal writers: `completeRun` (success via `completeDiagnosisRunTransition`), `finish`
  (failed/cancelled/deadline/ambiguous via `finishDiagnosisRunTransition`, which returns whether it
  won). The stale-run reconciler (`reconcileDiagnosisRuns`) also terminalizes deadline-exceeded runs
  outside the DO; it must ask the DO to capture.
- The DO does not record per-turn usage/timing today; add an optional `turnLog` to its state.
- Admin observability routes are mounted under `requireSuperadmin()` (`routes/admin.ts`).

## Design
- `services/debug-agent-traces.ts`: trace document (schemaVersion 1), `recordDebugAgentTrace`
  (redact whole document → R2 put `debug-agent-traces/<yyyy>/<mm>/<id>.json` → D1 index insert;
  never throws, bounded by a write timeout, deletes the orphan object if the index insert fails),
  list/get readers, bounded purge.
- D1 table `debug_agent_traces` (migration 0272, additive).
- Settings: `operations.debugAgentTraceRetentionDays` (default 180), `operations.debugAgentTraceWriteTimeoutMs` (default 5000).
- Routes: `GET /api/admin/observability/debug-agent-traces` and `/:traceId` (superadmin, read-only).

## Checklist
- [x] Migration + drizzle schema for `debug_agent_traces`
- [x] Trace module (build, redact, write, list, get, purge)
- [x] Wire inline driver: success + every failure path (turn limit, token ceiling, model error, budget)
- [x] Wire DO driver: completed, failed, cancelled, deadline exceeded, ambiguous; reconciler deadline path
- [x] Settings registry entries
- [x] Daily purge in operations telemetry retention
- [x] Superadmin read routes
- [x] Tests: success trace, turn-limit failed trace, R2 write failure does not break diagnosis, redaction, index lists both outcomes, TTL sweep deletes only expired, DO driver success + cancel
- [x] Docs: admin/observability docs mention traces
- [ ] Staging: real diagnosis → R2 object, index row, redaction; cleanup

## Acceptance criteria
- Every new debugging-agent run (triage or admin, success or failure) has a retrievable redacted trace.
- A failed trace write never fails or noticeably slows a diagnosis (bounded timeout).
- Traces older than the configured retention are deleted by the daily sweep; younger ones remain.
- Superadmin-only list and get routes.

## Throughput / cost (rule 81)
Per-run size bounded by the run token ceiling (messages ≈ 4 chars/token). Under ~300 KB/run, ≤120 triage runs/day → ≤36 MB/day;
180-day default retention → ≤6.5 GB worst case (~$0.10/month R2 storage). Sweep: 100 rows/batch × 20 batches/day = 2,000/day
capacity vs ≤~150 new/day.

## Review outcomes (Phase 5)
- security-auditor: no CRITICAL/HIGH. Fixed: email + IPv4 scrubbing for traces; DO failure message sanitized/capped; prefix guard + JSON-parse guard on read; prefix guard on purge; `r2Key` removed from API.
- cloudflare-specialist: no CRITICAL/HIGH. Fixed: index row written before the R2 object (no unsweepable orphans); reconciler trace captures run concurrently (one timeout per pass); `runId`/`diagnosisId` list filters use the new indexes; DO captureTerminalTrace documents its checkpoint semantics. Not done: UNIQUE(run_id) (the winning-transition guard already gives one trace per run).
- task-completion-validator: WARN (checklist unticked, staging pending) — checklist updated; staging below.
