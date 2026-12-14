# Fix remaining session-sleep failure causes, make sleep failures visible, never store signed URLs

## Problem

Production investigation 2026-12-09/10 (chat f7b9fa06, task 01M9EKPBB7ZZ8ZDRPAWK8NP5Z2).
The big Dec 2–7 wave (76 fallback sleeps) was an expired R2 credential and is fixed. Three
causes remain, and Raphaël asked for all of them to ship to production with two priorities:
**accurate information** and **no signed links stored**.

1. **A symlink, socket or FIFO in HOME blocks sleep** (idea 01M9EM2GWR5XQH282XGVA495Q4).
   Capture treats any non-regular, non-directory HOME entry as a skipped file
   (`session_snapshot_archive.go`, `session_snapshot_container_support.go`). The snapshot
   becomes `degraded/entries-skipped`, and sleep requires `available/none`
   (`session-sleep-execution.ts:verifyAndBeginSleepTeardown`). Live case: chat bb9a36b1, a
   23-byte PulseAudio runtime symlink (`~/.config/pulse/<id>-runtime`) created by
   Chromium/Playwright. Restore deliberately rejects links (`validateSnapshotHomeTar`, a
   security boundary), so archiving links is not an option.
2. **Snapshot artifact PUTs use the control-plane transport** (idea 01M9EM2RN6D79S1203DQ8AH701).
   `uploadPreparedSnapshotFile` goes through `controlPlaneHTTPClient` with
   `ResponseHeaderTimeout = 10s`. R2 checks `x-amz-checksum-sha256` over the whole object
   before it answers, so large HOME uploads fail with `timeout awaiting response headers`.
   This happened twice on 2026-12-09, and both chats slept without files.
3. **Observability and security** (idea 01M9EM31MNA0RD7B9G2KXAV9V7):
   - `session_snapshot_traces.outcome` is `success` for every capture whose artifact upload
     failed, because failures are swallowed into `manifest.Skipped`.
   - Background checkpoints are recorded as `operation='sleep'`.
   - Nothing reaches `platform_errors`, so `ops_search_errors` cannot see snapshot failures.
   - Go's `*url.Error` text embeds the presigned R2 URL (`X-Amz-Credential`,
     `X-Amz-Signature`). It is stored verbatim in `manifest_json.skipped[].reason` in D1 and
     in the R2 manifest copy (2 prod rows today).

## Research Findings

- Restore security boundary: `session_snapshot_container.go` (validate rejects non-dir/non-reg),
  `session_snapshot.go` `downloadAndExtractSessionStateTar` comment "rejects ... links,
  special entries". Decision: do NOT archive links. Omit non-regular entries (symlinks,
  sockets, FIFOs, devices) without degrading, and record them in a new
  `manifest.omitted` list so the record is accurate.
- `containsOnlyRegenerableOpenCodeSkips` (API) stays for snapshots from older agents.
- Upload path: `session_snapshot_upload.go:uploadPreparedSnapshotFile`; transport
  `internal/config/helpers.go:controlPlaneTransport`. API no-progress watchdog is 2 min
  (`session-sleep-snapshot-wait.ts` `DEFAULT_SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS`).
  Nothing reports progress while the PUT waits for headers, so a longer header timeout needs
  a progress heartbeat during upload (rule 78 §5).
- Trace path: VM `lifecycle_timings.go:lifecycleTimingPayload` (outcome only from returned
  error); API `routes/workspaces/lifecycle-timings.ts` (`outcome === 'error' ? 'error' :
'success'`), `services/session-snapshot-traces.ts` (errorTail only for `error`).
- Checkpoint vs sleep: every hibernate request sends `background: true`. Callers:
  `acp-activity-idle-snapshot.ts` (checkpoint), `operations-actions/executors.ts`
  retry_snapshot (checkpoint), `session-sleep-snapshot-wait.ts` (sleep). VM eviction builds
  its own input (a sleep-like pre-teardown capture).
- Shared enum `LIFECYCLE_PHASE_OPERATIONS` (`packages/shared`) gates
  `lifecycle_phase_timings.operation`. The insights MCP tool enum derives from it.
- Signed URL storage in prod: 2 `session_snapshots.manifest_json` rows; 0 in capture/sleep/
  recovery errors, traces, tasks, workspaces, platform_errors. The same manifest is copied to R2
  (`completeSessionSnapshot` → `manifestR2Key`), so a SQL-only migration cannot clean R2.
- Hourly cron `30 * * * *` → `runHourlyPlatformMaintenance` (Promise.allSettled jobs).
- `persistError(env.OBSERVABILITY_DATABASE, …)` writes platform_errors (fail-silent).
- Go `diagredact.Text` already redacts `x-amz-signature`/`x-amz-credential` values; the API's
  `redactSecretPatterns` does not.
- File sizes: `routes/workspaces/session-snapshots.ts` is 734 lines. Move the manifest schema
  into its own module (rule 18).

## Implementation Checklist

### VM agent (Go)

- [x] G1 Capture omits non-regular HOME/external-root entries (symlink/socket/fifo/device)
      into `manifest.Omitted` (bounded count + `OmittedCount`) instead of `Skipped`; both the
      standalone walk and the container `find` path (rule 61)
- [x] G2 Sanitize every diagnostic sent to the control plane: strip URL query strings and
      apply `diagredact` to skipped reasons, capture-failure errors, and trace error tails
- [x] G3 Dedicated artifact-upload HTTP client with configurable response-header timeout
      (`SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT`, default 2m), plus a progress heartbeat
      while an upload is in flight
- [x] G4 Hibernate body `purpose` ("sleep" | "checkpoint"); trace operation `checkpoint` for
      checkpoints; absent purpose stays `sleep` (old control planes)
- [x] G5 Trace outcome `degraded` (with failedPhase + sanitized errorTail) when the capture
      completed but the snapshot is not available/none
- [x] G6 Go tests: link/socket/fifo omitted and snapshot available/none (both runtimes);
      URL redaction from a real `*url.Error`; slow-header upload succeeds under the new
      transport and fails under 10s; degraded trace payload; checkpoint purpose

### API (TypeScript)

- [x] A1 Move manifest schema to `routes/workspaces/session-snapshot-manifest.ts`; accept
      optional `omitted`/`omittedCount`; sanitize skipped reasons (strip URL queries +
      redactSecretPatterns) before storing in D1/R2; sanitize `/failure` error
- [x] A2 `redactSecretPatterns`: redact `X-Amz-Signature`/`X-Amz-Credential`/
      `X-Amz-Security-Token`/`signature`/`sig` query values
- [x] A3 Persist a platform_error for every degraded snapshot completion (level error for
      artifact failures, warn for entry skips) and for every sleep fallback
- [x] A4 Send `purpose` from the three hibernate callers
- [x] A5 lifecycle-timings route: accept `checkpoint` operation and `degraded` outcome;
      traces keep the errorTail for degraded; phase timings record degraded as `error`;
      shared `LIFECYCLE_PHASE_OPERATIONS` gains `checkpoint` (rule 79 audit)
- [x] A6 Hourly bounded scrub: rows whose manifest_json still contains a signed-URL marker
      are rewritten in R2 (manifest object) and D1 (CAS on old value)
- [x] A7 API tests: complete route sanitizes and records omitted; platform_error persisted;
      trace degraded/checkpoint; scrub rewrites D1+R2 and leaves the candidate set
- [x] A8 Docs: session snapshot/sleep docs mention omitted runtime entries, trace outcomes,
      upload timeout env var

## Acceptance Criteria

- [x] A HOME with a symlink, socket and FIFO produces an `available/none` snapshot whose
      manifest lists them under `omitted`; restore is unchanged (still rejects links)
- [x] Artifact upload error text sent to or stored by the control plane never contains a URL
      query string or signature (Go producer + API defense-in-depth)
- [ ] Existing stored manifests with signed URLs are scrubbed in D1 and R2 after deploy (tested; prod effect verified post-deploy)
- [x] A degraded capture reports trace outcome `degraded` with failed phase and reason; a
      checkpoint reports operation `checkpoint`
- [x] Degraded completions, failed captures and fallback sleeps appear in platform_errors
- [x] Snapshot uploads tolerate R2 response delays beyond 10s (configurable) without tripping
      the 2-minute no-progress watchdog
- [x] Staging: a VM chat that ran Chromium sleeps cleanly; trace and platform_errors verified (pending Phase 6)

## References

- `.claude/rules/78-snapshot-capture-must-scale-with-the-session.md`, rules 54, 61, 62, 47, 81
- Ideas 01M9EM2GWR5XQH282XGVA495Q4, 01M9EM2RN6D79S1203DQ8AH701, 01M9EM31MNA0RD7B9G2KXAV9V7

## Implementation Notes

- Commits: 1e6b4fc1d (VM agent), 8415684dc (API), b87cfd2ef (timeout plumbing, docs, rule 78), c725e98a3 (format).
- Decision: links are omitted, not archived. Restore rejects links as a security boundary
  (`validateSnapshotHomeTar`). Archiving them would loosen that boundary and break wakes on any
  rolled-back agent.
- Signed URL storage: forward-fixed in the agent (`sanitizeSnapshotDiagnostic`) and the API
  (`sanitizeSnapshotDiagnosticText`, manifest/failure/restore-result/trace). The 2 existing prod
  manifests (D1 + R2 copy) are rewritten by the hourly `scrubStoredSessionSnapshotManifests`
  (batch 25; one bounded read per hour once empty).
- Throughput (rule 81): the scrub handles 25 rows/hour. Outer limit today is 2 rows, so one run.
  The forward fix means new rows never match.
- New knob `SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT` (default 2m) is plumbed through
  cloud-init and the Instant container launch, like the other snapshot timings.
- `session-snapshots.ts` route (734 lines) split: complete handler, manifest schema, helpers.
- Discrimination: 7 Go guards and 7 API guards each reverted once; the intended test went red.
  (zsh does not word-split `$VAR`, so run the revert harness under bash.)
- Rollout (rule 54): old agents send `sleep`/no outcome and are stored as before; a new agent
  against an old API gets `degraded` read as `success` and `checkpoint` rejected (best-effort
  telemetry only). The API deploys before new nodes boot.

### Review round 1 (Phase 5) fixes

- Symlink policy narrowed: only links inside the root or into /tmp,/run,/var/run,/dev/shm,/proc are
  omitted; a link to data elsewhere (e.g. ~/.claude -> /persist) still degrades. Container inventory
  gains `%l` (5 fields) so both runtimes decide from the link target.
- Fixed pre-existing duplicate skipped entries for harness paths in the container list builder.
- Heartbeat: cancellable report context, half-interval ticks, no warn on self-cancel.
- Errors keep their cause (not the *url.Error) after sanitizing.
- API: scrub batch size moved to `operations.snapshotManifestScrubBatchSize`; scrub stops scanning
  after a run finds nothing (KV latch); removes SigV4/box-object params whole so every candidate
  leaves the set; checks the CAS. Upload header timeout gets a runtime-tunables bootstrap exception.
- `/failure` writes a platform_errors row; lifecycle error helpers strip URL queries; unanchored
  SigV4 redaction; omitted schema bounds.
- Shared contract fixture `tests/fixtures/session-snapshot-agent-contract-v1.json` checked by Go and API.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3102 merged on 2026-12-10 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 1 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3102's description and comments, not re-run here.

The staging Chromium-style sleep criterion is ticked from #3102's staging evidence (Deploy Staging run 48497501296, chat `7f64d9ec…`: runtime links, FIFO and socket omitted, `sleep/success`). The production signed-URL scrub criterion stays unticked: it needs a production D1 count after the hourly scrub, which this reconciliation did not run. The scrub is a self-clearing hourly job over 2 known rows, so it is not tracked as separate work.
