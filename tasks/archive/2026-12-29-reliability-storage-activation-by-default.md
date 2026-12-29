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
  aligned cutover keeps every window starting before it (the one in progress at publication and
  the next) wholly in KV; absence is never
  cached so a version cannot keep using KV after publication; immutability means no version sees
  a moved cutover. The production quiet window guarded against pre-0197 ("prebridge") Workers that
  write KV without reading the record.
- Deploy paths all apply D1 migrations before the new Worker goes live: installer engine
  `migrations` phase (`scripts/deploy/installer-engine.ts`), the `deploy-reusable.yml` migration
  step (after config sync, before the Worker deploy), and self-host `celld d1 migrations apply`
  (`scripts/selfhost/deploy-steps.ts`, same `src/db/migrations` dir).
- `MCP_RATE_LIMIT_WINDOW_SECONDS` is not in any deploy var list and Wrangler replaces vars on
  deploy (`sync-wrangler-config.ts`, no `keep_vars`), so every hosted installation runs the 60 s
  default. Read 13:45Z (binding names and types only): absent as a var or secret on
  `sam-api-staging`, `sam2-api-staging2` and `sam-api-prod`. A fork can still set it (Worker var,
  self-host `secrets.env` or an older sealed bundle). Once the record exists every SAM tool call
  then throws (`MCP rate window differs from shared activation`), so deploys now refuse any other
  value before migrations (see checklist).
- Self-host exception to "migrations first": a fresh fleet or a no-lease deploy publishes the
  Worker and then migrates (`scripts/selfhost/deploy.ts`). Until the migration lands the record is
  absent and calls use KV, which is today's behaviour; the cutover two minutes later then applies.
- Binding audit across 91 release tags (history rewritten 2026-12-19, so tags, not commits):
  v2026.10.17 and earlier carry no 0197, no record read and neither binding; v2026.10.18 onward
  (64 tags) all carry 0197, the read in `_helpers.ts`, the boot-log read and both
  `MCP_RATE_COUNTER` and `WORKSPACE_BOOT_LOG` bindings. No released Worker reads the record without
  the bindings. A deploy that fails after the migration leaves a v2026.10.18+ Worker that switches
  at the cutover by itself; a pre-0197 Worker keeps writing KV, which at worst gives one extra quota
  per overlapped window (no lost counts).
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
- [x] Discrimination, re-run 14:20Z on the final seven-case file: no-op migration → 6 red (all but
      the hand-activated case); `NOT EXISTS` removed → 2 red (hand-activated, re-run)
- [x] Runbook section (`docs/architecture/reliability-c-storage-rollout.md`)
- [x] Public docs: `recent-product-changes.md` self-hoster note
- [x] Staging reference (`.agent-instructions/reference/rules/13-staging-verification-full.md`)
- [x] Update case asserts no lost or doubled count across the update (old Worker's KV count kept
      until the cutover, then the DO alone); boot log spanning the cutover keeps both lines
- [x] Window guard (`scripts/deploy/mcp-rate-window-guard.ts`): `generateApiWorkerEnv`
      (installer and CI), self-host `buildCelldConfig`, `secrets.env` and the sealed bundle
      (`resolveSealedSecrets`, recovery `--unset`) refuse a window other than 60 before migrations;
      test pins the guard to the migration's 60. Each guard deleted once: its test went red.
      The guard imports the Worker's parser from `packages/worker-core/src/positive-int.ts`, a
      module with no imports that `route-helpers.ts` re-exports unchanged. Importing it through
      `route-helpers.ts` pulled in `errors.ts` and the built shared package, which the Validate
      Deploy Scripts job does not build (CI failed on `c8d82ae`; reproduced locally with
      `packages/shared/dist` hidden, and clean that way after the move). No copy of the parser
- [x] Guard runs before migrations on both deploy paths, shown by tests that fail when the guard
      is skipped or moved after the migrations. Installer engine: `installer-engine.test.ts`
      ("generates the Worker config before the migrations": sync before d1-migration-safety, and
      a failing sync stops at configure-services with no migration or deploy) together with
      `sync-wrangler-config.test.ts` (the real config generator refuses 30). Self-host:
      `deploy-window-guard-order.test.ts` runs the real `deploy.ts` with fake celld, pnpm and
      docker on plaintext and sealed boxes, refusal with no celld call and a control that reaches
      `celld d1 migrations apply`. Each guard was skipped once and moved after the migrations once,
      and the refusal tests went red both times. The stuck case (a deploy that fails between
      0288 and the publish while the old Worker runs another window), what the operator sees and
      the way out are in the configuration reference and the rollout doc
- [x] Docs: configuration reference says the window is fixed; `.env.example`; architecture
      overview DO table; runbook (ordering exception, failed deploy, binding audit); workflow
      inputs verify-only after 0288
- [x] Follow-up Ideas filed: KV bridge removal `01MB10RMKJDGXQ7GPKT4BWYPRR`, per-isolate cache of a
      present record `01MB10RR45BTB6JCKK6V9BDR32`, first self-host (celld) run of both Durable
      Objects, unverified here, `01MB11E3X55RY21SE1FNF8Y7W9`
- [x] Full Worker suite green (local run timed out at 50 min on a shared machine without a summary;
      CI's sharded suite on the ready PR is the record. Reliability files: 27/27 locally) with the record now present in every test file.
      CI run 52553962478 on `56c3bfb`: every job passed except the staging-video gate (no video yet)
- [x] Staging2 live proof: burst fails before deploy (KV), record read back after deploy (rule 70),
      burst passes after cutover, and one VM workspace start whose boot log is read back through
      `GET /api/workspaces/:id` with no KV `bootlog:<id>` key (coordinator: a record that flips two
      stores must show both). Only VM workspace starts write boot logs; Instant writes none
      Done 17:55-18:14Z on `56c3bfb` (staging2 turn, video in Library `/pr-evidence/3376/`):
      record absent before the deploy (17:55:35Z); the deploy's own migration wrote it (published
      17:57:57Z, both cutovers 17:59:00Z, window 60); burst after cutover `ok=45 failed=0`, with
      `McpRateCounter` taking 53 DO requests against 55 `/mcp` requests and 0
      `mcp.rate_limit_check_failed` / window / `request_error` log events (search liveness: 202
      "mcp" events); smoke 12 passed, 1 skipped; VM workspace `01MB1G10NRVFEY06DV2AWD4T76` showed
      3, 5, then 12 boot-log steps through `GET /api/workspaces/:id`, `WorkspaceBootLog` took 8
      DO requests, no KV `bootlog:` key. The pre-deploy KV burst ran at 13:50Z (chat `a096c11b`,
      21 of 91 tool rows mention an error, not analysed further); the measured KV undercount is the
      local box's 6 of 47 below. Test VM, node, profile and chats deleted; staging2 released 18:14:30Z
- [x] Counter failures are diagnosable: `checkMcpRateLimit` logs `mcp.rate_limit_check_failed`
      (rate key, failed step, window, cutover, error) and rethrows, so the 500 is unchanged; test
      proven red with the log removed
- [x] A refused agent is told how long to wait: the 429 JSON-RPC message names the limit and the
      seconds left, with `error.data`; pinned on the real DO path (Workers test)
- [x] Docs state the self-host behaviour change (limit effectively unenforced before, exact after)
      and how to raise `MCP_RATE_LIMIT` on a box and on Cloudflare (`configuration.md`,
      `self-hosting.mdx`, rollout doc)
- [x] Local self-hosted box (coordinator request, 14:32–14:42Z): pinned celld 0.6.3 and pinned
      object store, `scripts/selfhost/deploy.ts`, real `tools/call` to `/mcp`. Upgrade box (main
      `047d3fc` then this branch, 0288 applied before the Worker) and fresh box (this branch from an
      empty database): after cutover 1, 45, 1 then 80 calls counted exactly, 429 from the 121st; main's
      KV path counted 6 of 47. Not exercised: boot-log Durable Object on a box, real DNS/TLS. Counter
      failure after cutover answers 500 (refused, not let through), from code reading

## Acceptance criteria

- [x] A new installation is activated by its first deploy's migrations (test: fresh-install case;
      Cloudflare live: only by tests, no new installation may be created; self-host: shown on a
      local box, fresh and upgraded)
- [x] An unactivated installation moves over at its next update (test: update case; live: staging2)
- [x] An activated installation's record is byte-identical (test; live: staging record unchanged is
      not exercised since staging is not deployed by this task; production read-only)
- [x] KV path removal proposed as a follow-up (Idea `01MB10RMKJDGXQ7GPKT4BWYPRR`)
- [x] A window other than 60 is refused at deploy before migrations, in every value a deploy writes
      (generated Worker vars, celld config, `secrets.env`, sealed bundle). Not covered: a Worker
      secret set by hand (none exists on staging, staging2 or production, read 13:45Z)

## Follow-up (proposed, not done)

Ideas `01MB10RMKJDGXQ7GPKT4BWYPRR` and `01MB10RR45BTB6JCKK6V9BDR32`. Remove the KV bridge in `checkMcpRateLimit` / `WorkspaceBootLog` and the workflow's publish path,
once every supported installation has applied 0288. Caveat: an installation can jump straight to
that release, so its design must handle the at most two minutes before the cutover the same
release's migration publishes.
