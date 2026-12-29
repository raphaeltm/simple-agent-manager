# Reliability storage activation by default

## Problem

On an installation where nobody ran the manual **Reliability Storage Activation** workflow, SAM tool
calls are rate-counted in KV with a read-then-put on one key per task per window. Workers KV allows
about one write a second to a key, so a quick burst (more than about ten calls in a few seconds from
one chat) fails. Production and `staging` were activated by hand; a new installation never is,
because nothing in the installer or deploy path publishes the record. Raphaël, 2026-12-29: "Better
request counter should be default then, no?"

Dispatched by coordinator task `01MAT689Y04HJPDHQ1PPS3RB9H`. The symptom was first written up by
PR #3348's benchmark (`tasks/backlog/2026-12-29-mcp-rate-counter-fails-fast-calls-in-kv-mode.md` on
branch `sam/take-over-finish-task-99ccvk`; not on main). That note's criterion 2 is this task;
criterion 3 (tolerate a failed KV write while still in KV mode) becomes moot once no installation
stays in KV mode, and is not done here.

## Research findings

- `checkMcpRateLimit` (`apps/api/src/routes/mcp/_helpers.ts`) pins `now`/window, then reads the
  record via `readStorageActivation` (`apps/api/src/services/reliability-storage.ts`): primary D1
  session, absent record never cached. Record present and `windowStart >= rateCutoverAt` → the
  `McpRateCounter` DO; otherwise KV read-then-put. Window mismatch fails closed.
- `WorkspaceBootLog` DO (`apps/api/src/durable-objects/workspace-boot-log.ts`, `usesSQLite`) reads
  the same record for `bootLogCutoverAt`; before it, KV is mirrored; legacy KV stays readable.
- Record: `platform_settings` key `reliability.storage.activation.v1`; migration 0197 triggers make
  it immutable (no update/delete/replace).
- Only writer today: `scripts/deploy/reliability-storage-activation.mjs` via the manual
  `.github/workflows/reliability-storage-activation.yml` (staging/production only).
- Why the protocol is timed, window-aligned and insert-once (runbook
  `docs/architecture/reliability-c-storage-rollout.md`): every corrected bridge version reads the
  one record per call, so old and new Worker versions agree on the owner of each window; a future
  aligned cutover keeps the window in progress at publication wholly in KV; absence is never
  cached so a version cannot keep using KV after publication; immutability means no version sees
  a moved cutover. The production quiet window guarded against pre-0197 ("prebridge") Workers that
  write KV without reading the record.
- Deploy paths all apply D1 migrations before the new Worker goes live: installer engine
  `migrations` phase (`scripts/deploy/installer-engine.ts`, also the legacy CI profile used by
  `deploy-reusable.yml`), and self-host `celld d1 migrations apply`
  (`scripts/selfhost/deploy-steps.ts`, same `src/db/migrations` dir).
- `MCP_RATE_LIMIT_WINDOW_SECONDS` is not in any deploy var list and Wrangler replaces vars on
  deploy (`sync-wrangler-config.ts`, no `keep_vars`), so every installation runs the 60 s default.
- Staging deploys accept a database ahead of the branch (`refuseRollback`, `allowNewerDatabase`), so
  deploying this branch to staging2 cannot block later main deploys there.
- Read-only, 2026-12-29 13:19Z: production activated
  (`{"publishedAt":1792253144,"rateCutoverAt":1792253700,"bootLogCutoverAt":1792253700,"windowSeconds":60}`),
  `staging` activated, `staging2` NOT activated.

## Design

One D1 migration, `0288_reliability_storage_activation_default.sql`, performs the same insert as
the workflow with `WHERE NOT EXISTS`: `publishedAt` = migration clock, cutover = second 60 s
boundary after it, `windowSeconds` = 60. No runtime code change.

Per-call cost (rule 60): unchanged, one primary D1 read per SAM tool call and per boot-log
operation. After this change the record is always present, so a per-isolate cache of a present
(immutable) record could remove that read; not done here (coordinator asked not to widen).

## Implementation checklist

- [x] Migration 0288 (insert-once, future aligned cutover, window 60)
- [x] Worker tests through the real migration chain: fresh install, update from no record,
      hand-activated unchanged byte for byte, idempotent re-run, post-cutover burst exact on the DO
      with no KV write, boot log DO-only after cutover
- [x] Discrimination: no-op migration → 5 tests red; `NOT EXISTS` removed → 2 tests red
- [x] Runbook section (`docs/architecture/reliability-c-storage-rollout.md`)
- [x] Public docs: `recent-product-changes.md` self-hoster note
- [x] Staging reference (`.agent-instructions/reference/rules/13-staging-verification-full.md`)
- [ ] Full Worker suite green with the record now present in every test file
- [ ] Staging2 live proof: burst fails before deploy (KV), record read back after deploy (rule 70),
      burst passes after cutover

## Acceptance criteria

- [ ] A new installation is activated by its first deploy's migrations (test: fresh-install case;
      live: only by tests, no new installation may be created)
- [ ] An unactivated installation moves over at its next update (test: update case; live: staging2)
- [ ] An activated installation's record is byte-identical (test; live: staging record unchanged is
      not exercised since staging is not deployed by this task; production read-only)
- [ ] KV path removal proposed as a follow-up

## Follow-up (proposed, not done)

Remove the KV bridge in `checkMcpRateLimit` / `WorkspaceBootLog` and the workflow's publish path,
once every supported installation has applied 0288. Caveat: an installation can jump straight to
that release, so its design must handle the at most two minutes before the cutover the same
release's migration publishes.
