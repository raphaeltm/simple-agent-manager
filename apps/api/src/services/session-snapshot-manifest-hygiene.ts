/**
 * Keep signed URLs out of stored session snapshot manifests (D1 `manifest_json` and the R2
 * manifest copy). Raphaël, 2026-12-10: signed links must never be stored.
 *
 * - `sanitizeSessionSnapshotManifest` runs on every manifest the completion route stores.
 * - `scrubStoredSessionSnapshotManifests` rewrites manifests stored before that guard existed
 *   (two production rows on 2026-12-10). It runs hourly and rewrites at most
 *   `operations.snapshotManifestScrubBatchSize` rows. Every selected row loses its marker, so the
 *   candidate set only shrinks. The first run that finds none records that in KV, and every
 *   later run is a single KV read.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { resolveOperationsTelemetrySetting } from './operations-telemetry-settings';
import { redactUrlQueryStrings, sanitizeSnapshotDiagnosticText } from './secret-redaction';
import type { SessionSnapshotManifest } from './session-snapshot-artifacts';

/**
 * Remove signed URLs and credential shapes from every free-text field before the manifest is
 * stored in D1 and copied to R2. Transport errors quote presigned R2 upload URLs, and signed
 * URLs must never be stored. Paths only lose URL query strings and signed-URL parameters (a
 * download can be saved under its URL's name), so a path is never rewritten by a generic secret
 * shape.
 */
export function sanitizeSessionSnapshotManifest(
  manifest: SessionSnapshotManifest
): SessionSnapshotManifest {
  return {
    ...manifest,
    skipped: manifest.skipped.map((entry) => ({
      ...entry,
      path: stripSignedUrls(entry.path),
      reason: sanitizeSnapshotDiagnosticText(entry.reason),
    })),
    ...(manifest.omitted
      ? {
          omitted: manifest.omitted.map((entry) => ({
            ...entry,
            path: stripSignedUrls(entry.path),
          })),
        }
      : {}),
    ...(manifest.leftOut
      ? {
          leftOut: manifest.leftOut.map((entry) => ({
            ...entry,
            path: stripSignedUrls(entry.path),
            reason: sanitizeSnapshotDiagnosticText(entry.reason),
          })),
        }
      : {}),
  };
}

/**
 * KV key recording that a run found nothing left to scrub. The completion route sanitizes
 * every manifest it stores, so no later row can match: once the set is empty the job stops
 * scanning `session_snapshots` (a LIKE scan cannot use an index).
 */
export const SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY =
  'session-snapshot-manifest-scrub:v1:done';
/** How long the "nothing left" record suppresses the scan (30 days). */
export const SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Rows still holding a SigV4 presigned-URL parameter. Matching the parameter WITH its `=` means
 * every match is something `scrubStoredManifestJson` removes, so a selected row always changes
 * and leaves the candidate set. LIKE is ASCII case-insensitive in SQLite.
 */
const SIGNED_URL_MARKER_SQL =
  "(manifest_json LIKE '%X-Amz-Signature=%' OR manifest_json LIKE '%X-Amz-Credential=%'" +
  " OR manifest_json LIKE '%box-objects?token=%')";

/**
 * SigV4 query parameters and self-host box-object tokens (`selfhost/object-urls/signer.ts`),
 * with or without a URL scheme around them; removed whole.
 */
const SIGNED_QUERY_PARAMETER =
  /[?&]?(?:x-amz-(?:signature|credential|security-token)|(?<=box-objects\?)token)=[^&\s"'<>#\\]*/gi;

/** JSON-safe fallback for an unparseable manifest: never consumes a backslash or quote. */
const RAW_URL_QUERY = /(https?:\/\/[^\s"'<>?#\\]+)\?[^\s"'<>#\\]*/gi;

function stripSignedUrls(value: string): string {
  return redactUrlQueryStrings(value).replace(SIGNED_QUERY_PARAMETER, '[REDACTED]');
}

function stripSignedUrlsDeep(value: unknown): unknown {
  if (typeof value === 'string') return stripSignedUrls(value);
  if (Array.isArray(value)) return value.map(stripSignedUrlsDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, stripSignedUrlsDeep(entry)])
    );
  }
  return value;
}

/** Remove every URL query string and SigV4 parameter from stored manifest JSON, keeping it valid. */
export function scrubStoredManifestJson(manifestJson: string): string {
  try {
    return JSON.stringify(stripSignedUrlsDeep(JSON.parse(manifestJson)));
  } catch {
    return manifestJson
      .replace(RAW_URL_QUERY, '$1?[REDACTED]')
      .replace(SIGNED_QUERY_PARAMETER, '[REDACTED]');
  }
}

export interface SessionSnapshotManifestScrubResult {
  /** True once a run found nothing to scrub; later runs skip the scan. */
  done: boolean;
  candidates: number;
  scrubbed: number;
  /** The row changed between read and write; the next run re-reads it. */
  raced: number;
  failed: number;
}

interface ScrubCandidateRow {
  chat_session_id: string;
  manifest_r2_key: string | null;
  manifest_json: string;
}

export async function scrubStoredSessionSnapshotManifests(
  env: Env
): Promise<SessionSnapshotManifestScrubResult> {
  const result: SessionSnapshotManifestScrubResult = {
    done: false,
    candidates: 0,
    scrubbed: 0,
    raced: 0,
    failed: 0,
  };
  if (await env.KV.get(SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY)) {
    return { ...result, done: true };
  }
  const batchSize = await resolveOperationsTelemetrySetting(env, 'snapshotManifestScrubBatchSize');
  const { results } = await env.DATABASE.prepare(
    `SELECT chat_session_id, manifest_r2_key, manifest_json FROM session_snapshots
      WHERE manifest_json IS NOT NULL AND ${SIGNED_URL_MARKER_SQL}
      ORDER BY chat_session_id LIMIT ?`
  )
    .bind(batchSize)
    .all<ScrubCandidateRow>();
  result.candidates = results.length;
  if (results.length === 0) {
    // Expires so the check re-runs now and then, in case a future regression stores one again.
    await env.KV.put(SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_KV_KEY, new Date().toISOString(), {
      expirationTtl: SESSION_SNAPSHOT_MANIFEST_SCRUB_DONE_TTL_SECONDS,
    });
    log.info('session_snapshot.manifest_scrub_complete', {});
    return { ...result, done: true };
  }
  for (const row of results) {
    try {
      const scrubbed = scrubStoredManifestJson(row.manifest_json);
      // R2 first: if the D1 write then loses its compare-and-set, the next run sees the row
      // again and rewrites R2 from the newer value.
      if (row.manifest_r2_key && (await env.R2.head(row.manifest_r2_key))) {
        await env.R2.put(row.manifest_r2_key, scrubbed, {
          httpMetadata: { contentType: 'application/json' },
        });
      }
      const updated = await env.DATABASE.prepare(
        `UPDATE session_snapshots SET manifest_json = ?
          WHERE chat_session_id = ? AND manifest_json = ?`
      )
        .bind(scrubbed, row.chat_session_id, row.manifest_json)
        .run();
      if ((updated.meta.changes ?? 0) === 1) result.scrubbed += 1;
      else result.raced += 1;
    } catch (error) {
      result.failed += 1;
      log.error('session_snapshot.manifest_scrub_failed', {
        chatSessionId: row.chat_session_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (result.failed > 0 && result.failed === result.candidates) {
    // Every selected row failed: they hold the whole batch, and rows behind them wait.
    log.error('session_snapshot.manifest_scrub_batch_blocked', { ...result });
  } else {
    log.info('session_snapshot.manifest_scrub', { ...result });
  }
  return result;
}
