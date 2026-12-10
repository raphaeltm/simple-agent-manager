/**
 * Keep signed URLs out of stored session snapshot manifests (D1 `manifest_json` and the R2
 * manifest copy). Raphaël, 2026-12-10: signed links must never be stored.
 *
 * - `sanitizeSessionSnapshotManifest` runs on every manifest the completion route stores.
 * - `scrubStoredSessionSnapshotManifests` rewrites manifests stored before that guard existed
 *   (two production rows on 2026-12-10). It runs hourly, reads at most
 *   `SESSION_SNAPSHOT_MANIFEST_SCRUB_BATCH_SIZE` rows, and a scrubbed row no longer matches
 *   its predicate, so the candidate set only shrinks. Once empty, each run is one bounded
 *   read that returns nothing.
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { redactUrlQueryStrings, sanitizeSnapshotDiagnosticText } from './secret-redaction';
import type { SessionSnapshotManifest } from './session-snapshot-artifacts';

/**
 * Remove signed URLs and credential shapes from every free-text field before the manifest is
 * stored in D1 and copied to R2. Transport errors quote presigned R2 upload URLs, and signed
 * URLs must never be stored. Paths only lose URL query strings, so a path is never rewritten
 * by a generic secret shape.
 */
export function sanitizeSessionSnapshotManifest(
  manifest: SessionSnapshotManifest
): SessionSnapshotManifest {
  return {
    ...manifest,
    skipped: manifest.skipped.map((entry) => ({
      ...entry,
      path: redactUrlQueryStrings(entry.path),
      reason: sanitizeSnapshotDiagnosticText(entry.reason),
    })),
    ...(manifest.omitted
      ? {
          omitted: manifest.omitted.map((entry) => ({
            ...entry,
            path: redactUrlQueryStrings(entry.path),
          })),
        }
      : {}),
  };
}

export const DEFAULT_SESSION_SNAPSHOT_MANIFEST_SCRUB_BATCH_SIZE = 25;

/** SigV4 presigned-URL query parameters; LIKE is ASCII case-insensitive in SQLite. */
const SIGNED_URL_MARKER_SQL =
  "(manifest_json LIKE '%X-Amz-Signature%' OR manifest_json LIKE '%X-Amz-Credential%')";

/** JSON-safe fallback for an unparseable manifest: never consumes a backslash or quote. */
const RAW_URL_QUERY = /(https?:\/\/[^\s"'<>?#\\]+)\?[^\s"'<>#\\]*/gi;

function stripUrlQueriesDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactUrlQueryStrings(value);
  if (Array.isArray(value)) return value.map(stripUrlQueriesDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, stripUrlQueriesDeep(entry)])
    );
  }
  return value;
}

/** Remove every URL query string from stored manifest JSON, keeping it valid JSON. */
export function scrubStoredManifestJson(manifestJson: string): string {
  try {
    return JSON.stringify(stripUrlQueriesDeep(JSON.parse(manifestJson)));
  } catch {
    return manifestJson.replace(RAW_URL_QUERY, '$1?[REDACTED]');
  }
}

export interface SessionSnapshotManifestScrubResult {
  candidates: number;
  scrubbed: number;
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
  const batchSize = parsePositiveInt(
    env.SESSION_SNAPSHOT_MANIFEST_SCRUB_BATCH_SIZE,
    DEFAULT_SESSION_SNAPSHOT_MANIFEST_SCRUB_BATCH_SIZE
  );
  const { results } = await env.DATABASE.prepare(
    `SELECT chat_session_id, manifest_r2_key, manifest_json FROM session_snapshots
      WHERE manifest_json IS NOT NULL AND ${SIGNED_URL_MARKER_SQL}
      ORDER BY chat_session_id LIMIT ?`
  )
    .bind(batchSize)
    .all<ScrubCandidateRow>();
  const result: SessionSnapshotManifestScrubResult = {
    candidates: results.length,
    scrubbed: 0,
    failed: 0,
  };
  for (const row of results) {
    try {
      const scrubbed = scrubStoredManifestJson(row.manifest_json);
      if (scrubbed === row.manifest_json) {
        throw new Error('manifest matched the signed-URL marker but contained no URL query');
      }
      // R2 first: if the D1 write then loses its compare-and-set, the next run sees the row
      // again and rewrites R2 from the newer value.
      if (row.manifest_r2_key && (await env.R2.head(row.manifest_r2_key))) {
        await env.R2.put(row.manifest_r2_key, scrubbed, {
          httpMetadata: { contentType: 'application/json' },
        });
      }
      await env.DATABASE.prepare(
        `UPDATE session_snapshots SET manifest_json = ?
          WHERE chat_session_id = ? AND manifest_json = ?`
      )
        .bind(scrubbed, row.chat_session_id, row.manifest_json)
        .run();
      result.scrubbed += 1;
    } catch (error) {
      result.failed += 1;
      log.error('session_snapshot.manifest_scrub_failed', {
        chatSessionId: row.chat_session_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (result.candidates > 0) log.info('session_snapshot.manifest_scrub', { ...result });
  return result;
}
