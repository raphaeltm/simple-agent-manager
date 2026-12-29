# Reliability C storage rollout

MCP admission uses a dedicated SQLite `McpRateCounter` per existing task/agent-session/workspace fallback identity. Boot logs use a dedicated `WorkspaceBootLog` per workspace. Neither adds traffic to ProjectData. Wrangler migration v22 adds both SQLite classes and bindings; generated environments copy these top-level bindings. Existing installations append v22; new installations replay the unchanged earlier migrations plus v22.

## Activation by default (migration 0288, 2026-12-29)

Every installation now publishes the activation record from D1 migration
`0288_reliability_storage_activation_default.sql`. No workflow run is needed, on a new installation
or on an update. The installer engine's `migrations` phase (`scripts/deploy/installer-engine.ts`),
the `deploy-reusable.yml` migration step (after config sync, before the Worker deploy) and an
ordinary self-host update (`scripts/selfhost/deploy.ts`,
`celld d1 migrations apply` while a node holds a lease) apply it before the new Worker version goes
live. A fresh self-host fleet, or a self-host deploy that finds no lease, deploys the Worker first
and migrates right after; that is harmless because the runtime code is unchanged and a missing
record means the KV bridge until the migration lands.

The migration writes the same record the workflow's `INSERT_ACTIVATION` writes and keeps its
properties:

- **Insert-once.** `WHERE NOT EXISTS` leaves an existing record byte-identical, so installations
  activated by hand (production on 2026-10-17, `staging`) are unchanged. Migration 0197's triggers
  still refuse any update, delete or replace, and re-running 0288 (for example after a renumber) is a
  no-op.
- **A future, window-aligned cutover.** `rateCutoverAt = bootLogCutoverAt` is the second 60-second
  boundary after the migration's own clock (61 to 120 seconds ahead). Every Worker version since
  migration 0197 (v2026.10.18 and every later release; each also declares both `MCP_RATE_COUNTER`
  and `WORKSPACE_BOOT_LOG`) reads the record on every call without caching and pins its window
  before reading, so the Worker that is live while the migration runs and the one deployed after it
  agree on which store owns each window: every window starting before the cutover (the one in
  progress at publication and the next one) stays in KV, every window from the cutover on is Durable
  Object only. A deploy that fails after its migration leaves such a Worker
  live, which switches at the cutover on its own.
- **`windowSeconds = 60`**, the code default `DEFAULT_MCP_RATE_LIMIT_WINDOW_SECONDS`. The window is
  no longer a free setting: `checkMcpRateLimit` fails every call closed when the Worker's
  `MCP_RATE_LIMIT_WINDOW_SECONDS` differs from the record's, and the record cannot change. Deploys
  refuse, before migrations, a window other than 60 in the generated Worker vars
  (`generateApiWorkerEnv`), in self-host's celld config and `secrets.env`, and in self-host's
  sealed secrets (`resolveSealedSecrets`, which names `--unset` for a value an older bundle still
  holds); see `scripts/deploy/mcp-rate-window-guard.ts`. A never-activated installation whose
  running Worker uses another window is exposed between migration 0288 and the Worker switch (both
  deploy paths migrate first), so the refusal tells the operator to redeploy the current version
  with the window removed before updating. Tests show the guard runs before any migration on both
  paths and fails if it is skipped or moved after them: `installer-engine.test.ts` ("generates the
  Worker config before the migrations") with `sync-wrangler-config.test.ts`, and self-host
  `deploy-window-guard-order.test.ts`, which runs the real `deploy.ts` against a fake celld. If such
  a deploy fails after migration 0288 and before the publish, the old Worker answers every SAM tool
  call with a 500 (`request_error`, `MCP rate window differs from shared activation`) until a Worker
  with window 60 is live. The way out, also in the configuration reference: with the variable
  removed, run the same update again (0288 is already applied, so it goes on to the publish), or
  deploy the previous version without the variable. Every release that has this check (v2026.12.19
  on) also has the `MCP_RATE_COUNTER` binding, so it can run past the cutover. A Worker rollback
  does not help, because it brings back the old window. Neither staging installation sets the variable
  (2026-12-29, Worker settings API), and it has no GitHub Environment override; only a
  self-host `secrets.env` or a fork's `wrangler.toml` can set it. The guard does not check a Cloudflare
  Worker secret of that name set by hand: a deploy can see the name but not the value, and a secret
  set to 60 is harmless. No deploy path creates one, and on 2026-12-29 none existed on `staging`,
  `staging2` or production. An operator who set one must remove it or set it to 60. An installation published by hand with
  another window (none is known) would have its deploys refused with the same message.

What the quiet window below protected against still applies, bounded, to one case only: an
installation updating directly from a release before migration 0197 (v2026.10.17 or older), whose
old Worker writes KV without reading the record. Until its new Worker is live, that old Worker can
admit one extra quota of calls per identity for every window it overlaps, and its direct boot-log
KV writes stay visible through the boot-log Durable Object's legacy read until a clear suppresses
them. An installation on any later release reads the record and needs no quiet window.

This is the first time a self-host box runs the two Durable Object paths, since the workflow only
targeted `staging` and production. They use the same Durable Object classes and bindings as every
other installation. On 2026-12-29 the SAM tools counter was run on a local self-host box (the pinned
celld 0.6.3 and the pinned object store, deployed with `scripts/selfhost/deploy.ts` and real
`tools/call` requests to `/mcp`; no Docker, key agent or Caddy). Both a box deployed fresh from this
change and a box deployed from the previous `main` then updated counted every call exactly after the
cutover and refused the 121st call in a window with 429. Before the cutover the old KV path counted 6
of 47 parallel calls on that box: celld's KV loses concurrent updates instead of rejecting them, so a
self-host box under-counts rather than failing calls. The boot-log Durable Object was not exercised
on a box, and no box behind real DNS and TLS has run it.

When a call cannot reach the counter after the cutover (the Durable Object throws, or the binding
is missing), `checkMcpRateLimit` throws and the request answers 500: the call is refused, not let
through uncounted. Before the cutover a KV failure is refused the same way. A record that cannot be
read or parsed refuses every call too, since it is read on every call. This comes from reading the
code and the helper tests, not from a live failure. Every such refusal logs
`mcp.rate_limit_check_failed` with:

- the rate key (the task id when there is one)
- the failed step: `activation_read`, `durable_counter` or `kv_counter`
- the window and the cutover
- the error

So "every tool call fails" can be traced from stored Worker logs alone.

For a self-host box this is a behaviour change: the limit (`MCP_RATE_LIMIT`, 120 a minute per task)
was in practice not enforced, and after the update it is enforced exactly. A refused call gets 429,
`Retry-After`, and a JSON-RPC message that names the limit and the seconds to wait. The public
configuration reference documents this and how to raise the limit.

Tests:

- `apps/api/tests/workers/reliability-storage-default-activation.test.ts` applies the real
  migration chain (fresh installation). It re-runs 0288 on a database with no record (an update:
  the window in progress keeps its KV count) and on one with a hand-published record (unchanged).
  It drives a post-cutover burst through `checkMcpRateLimit` and a boot log that spans the cutover
  through the boot-log Durable Object (`appendBootLog`, `getBootLogs`); the HTTP routes are covered
  by the older `reliability-storage.test.ts` with a hand-published record.
- `scripts/quality/mcp-rate-window-guard.test.ts`, `scripts/quality/sync-wrangler-config.test.ts`,
  `scripts/selfhost/celld-config.test.ts` and `scripts/selfhost/sealed-mcp-window.test.ts` cover
  the deploy refusals.

Once every installation has applied 0288, the workflow's publish path is unreachable (an existing
record makes it read-only), and the KV paths serve only the windows before the cutover and,
for boot logs, legacy entries read through the Durable Object until they expire. Removing the KV
bridge and the publish path is proposed as a follow-up, not done here; it must still allow an
installation that jumps straight to that release its two minutes before the cutover.

## Shared activation and approved quiet-window cutover (historical, manual path)

On 2026-10-17 at 11:41 UTC the user authorized a proportionate quiet-window cutover after the MCP, workspace start/restart/rebuild, failure/recovery and compatible rollback checks pass. SAM has the owner and two infrequent users. Possible extra authenticated admissions and omitted bounded diagnostic progress lines from old invocations are accepted. Old overlap has no proven 60-second ceiling. This supersedes the historical global prebridge-retirement/provider-support prerequisite; no support contact, cancellation, forced stop, credential or security change is authorized.

The release owner must verify actual agent work and provisioning through supported activity/lifecycle evidence immediately before publication. Running VMs alone do not imply busy agents. Account explicitly for the release session: it may perform the release operation, but must have no workspace provisioning or unrelated agent work in flight. Coordinate the parent and other active agents to finish naturally. If the window cannot be achieved, report the exact active work needing pause; do not stop it. Record the observations and timestamps with release evidence.

All corrected bridge versions read the same deployment-owned `platform_settings` record, key `reliability.storage.activation.v1`, through a fresh `DATABASE.withSession('first-primary')` query. Missing records mean KV bridge mode; database errors, malformed records, and window mismatch fail closed. Neither absence nor activation is cached. Per-version `MCP_RATE_COUNTER_CUTOVER_AT` and `BOOT_LOG_STORAGE_CUTOVER_AT` are no longer authoritative and must not be used to activate storage.

After the approved quiet-window and release gates pass, the sole release owner publishes the record exactly once using an atomic insert. Fields are Unix seconds: `publishedAt`, `rateCutoverAt`, `bootLogCutoverAt`, and `windowSeconds`. Both cutovers must be strictly later than publication; the rate cutover must align with the frozen window. Use this parameterized statement against the primary database (parameters: ?1 is the documented activation key, ?2 is the single future aligned cutover for both stores, and ?3 is the frozen window; supplied by the release owner):

```sql
INSERT INTO platform_settings (key, value)
SELECT ?1, json_object('publishedAt', unixepoch(), 'rateCutoverAt', CAST(?2 AS INTEGER),
  'bootLogCutoverAt', CAST(?2 AS INTEGER), 'windowSeconds', CAST(?3 AS INTEGER))
WHERE typeof(?2) IN ('integer', 'real') AND typeof(?3) IN ('integer', 'real')
  AND ?2 = CAST(?2 AS INTEGER) AND ?3 = CAST(?3 AS INTEGER)
  AND ?2 > unixepoch() AND ?3 > 0 AND CAST(?2 AS INTEGER) % CAST(?3 AS INTEGER) = 0
  AND NOT EXISTS (SELECT 1 FROM platform_settings WHERE key = ?1);
```

For releases before migration 0288, the deployment-owned **Reliability Storage Activation** GitHub workflow (`reliability-storage-activation.yml`) was the supported publication path; on an installation that applied 0288 it only verifies (preflight and evidence, with the stored cutover). It uses the existing environment deployment secrets and shares the ordinary deployment lock; production runs only from `main`. No new admin/API mutation route or credential is added. The normal deploy stamps `commit:<exact SHA>` into the Worker version message. Pin `environment`, `expected_sha`, `expected_version` (the actual single version at 100%) and a future aligned `cutover_at`. Both stores use this same cutover. Run first with `publish=false`: it verifies the live SHA/version, DO bindings, primary DATABASE identity, effective MCP window and existing immutable record without writing. This preflight does not establish write authority; only successful staging publication does.

Staging and production both use that workflow; the Deploy Staging `activation_only` path was retired with the Deploy Staging workflow on 2026-12-14.

After actual release/quiet-window observations are recorded, run with `publish=true` and retain the `reliability-storage-activation-<environment>` artifact. The script rechecks the live candidate immediately before one parameterized insert and requires exact readback. A failed or ambiguous response requires inspecting the record before retrying. Keep the same requested cutover on retry; an existing exact record is read-only success, a conflict aborts. Never move an already published cutover. If the unpublished cutover expired during preflight, select a new future aligned time only after confirming no record exists, then rerun preflight. The script never logs complete version/settings responses, because plaintext bindings can contain sensitive data.

For postactivation data evidence, the same workflow accepts paired `verify_workspace_id` and `verify_rate_identity`. Use exact own release ULIDs, `publish=false`, the original cutover and current pinned live SHA/version. Verification requires the matching immutable record and elapsed cutover. It resolves the unique SQLite namespaces for that Worker and runs fixed SELECT aggregates for log count/reporter timestamps/expiry/suppression state and at most four counter windows. It emits no log messages or payloads and requires zero SELECT rows written. This uses the existing deployment credential; the debugging token returned 403 for Data Studio on staging, and no permissions were broadened. Count 0 or empty counters alone prove no successful workload. Reporter timestamps are not receipt clocks; raw SQL does not invoke application expiry cleanup, so interpret `expiresAt` explicitly. Zero query writes do not rule out concurrent normal callback writes. Compare scoped KV hashes separately and distinguish accepted old outliers. [Cloudflare Data Studio permissions](https://developers.cloudflare.com/durable-objects/observability/data-studio/).

Cloudflare REST binds JSON numbers as SQLite REAL even for whole numbers (verified read-only on staging). The insert validates exact integral numeric values and casts them for the stored JSON; strings and fractional timestamps/windows are rejected.

Read back and verify the exact immutable record before proceeding. A zero-row insert is not evidence of successful publication. For an idempotent replay, read back the original record and compare the requested cutovers/window exactly; a conflicting record aborts the operation. The supported statement selects no row when a record exists; raw duplicate inserts (even identical), OR IGNORE and OR REPLACE are rejected by guards. Migration 0197 rejects updates, deletes, conflicting inserts, and INSERT OR REPLACE for this key, including generic settings helpers; an existing record must be read and verified rather than overwritten. Never update, delete, reschedule, or replace a published record; freeze rate-window size and identity derivation. The SQL examples in tests replace records solely to isolate fixtures, not as an operational procedure.

MCP pins `now`, window start, and reset before awaiting shared configuration. An old env-unset bridge held at the request body therefore consults the same record when it eventually reaches admission. A lookup that began before publication keeps its prepublication window even if it resumes after activation. The current window remains KV-owned until its reset; new windows are DO-only, without seeding or fallback.

All bridge boot-log reads, appends, replacements, and clears go through the same workspace DO even before activation. Its lock spans primary configuration lookup and the full awaited legacy KV operation. A legacy put cannot overtake an activated clear. Clears/replacements persist their SQLite view and legacy suppression marker even before activation, with later bridge appends ordered in that view and mirrored to KV until activation. SQLite clears/replacements retain their durable legacy suppression marker so delayed KV visibility cannot resurrect cleared data. Legacy records retain their original KV TTL; corrected bridge versions produce no expected postactivation hot KV writes. A delayed prebridge invocation may still write KV, admit extra authenticated calls, or omit diagnostic entries from the SQLite view; report any observed outlier separately.

## Rollback and abort

Publication now happens in the deploy's migrations, so there is no separate pre-publication gate. After publication, only roll back to a corrected bridge that consults the same primary record and preserves bindings, DO protocol, rate window and identity derivation. Per-version timestamps, an uncorrected C bridge, or a prebridge KV-only binary are not compatible rollback artifacts. Do not delete namespaces or reuse migration tags. A failed deployment never permits falling back to KV after activation; forward-fix with the immutable record intact.

## Retention and deduplication

Rate count is capped at the configured limit; one row per live window, expired rows removed on admission/alarm. Log entries are capped by `BOOT_LOG_MAX_ENTRIES` (default 50), and receipt-based inactivity expiry uses `BOOT_LOG_TTL_SECONDS` (default 1800). Clears and expiry retain one small metadata row per workspace, not log payloads. No periodic global sweeps or new timers are added.

A retry with the same original timestamp and identical step/status/message/detail is deduplicated while that entry is retained. Distinct payloads remain distinct; retries without an original timestamp cannot be recognized (the existing callback supplies server time). Identical legitimate events in the reporter's second-resolution timestamp collide; the log is a bounded provisioning progress view, not an audit ledger. The Go reporter and callback authentication contract are unchanged.

## Consolidated staging evidence required

The sole C release owner coordinates a staging slot with the parent and current owner, pins the reconciled C-only head on current main, and runs one focused shared sweep: bridge unset and existing KV records; migrations/bindings on clean and existing installs; shared-record future activation and last KV window; held-body env-unset bridge regression; delayed legacy KV put versus activated clear; concurrent MCP bursts with exact admission/header checks and fallback identities; restart without quota reset; mixed compatible versions and rollback after consumed quota; callback started/completed burst, retry dedupe, cap/TTL, clear before import and after restart, legacy read compatibility and no new hot KV writes; injected DO failures fail closed. Provision one normal configured-pool VM to generate real callbacks, verify heartbeat/workspace access, then clean it up. The parent retains A/B/C orchestration; the C owner deploys only after the current staging owner explicitly releases the slot. Existing A/B runtime evidence is preserved rather than repeating their broad matrices.

Cloudflare references: [SQLite transactions](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).

## Historical retirement research (superseded operational prerequisite)

The 2026-10-16 analysis correctly established that held prebridge HTTP bodies and deferred direct KV writes cannot be retroactively fenced by the new DO protocol. MCP authenticates before the body and calculates its window afterward; boot-log validation precedes callback authentication/resource/identity checks. Direct old writes bypass DO ordering. These facts remain relevant residual-risk evidence, not a provider-support or global-retirement release gate under the explicit 2026-10-17 acceptance above. The original research and unsent provider inquiry remain preserved in the task and [inquiry document](reliability-c-provider-inquiry.md); do not send it.

Restart and rebuild must clear logs before runtime dispatch. An activation lookup/DO clear failure must follow fenced lifecycle recovery, allow retry and never silently skip clear or dispatch with stale logs. A total D1 outage can also prevent the recovery write and is distinct from a recoverable log-store failure. MCP activation/DO errors fail closed without KV fallback; recovery must preserve the same identity/window and consumed quota.
