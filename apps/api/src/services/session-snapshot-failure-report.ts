/**
 * Durable, queryable records of session snapshot failures (platform_errors).
 *
 * A failed artifact upload used to live only inside the snapshot row's manifest, which the
 * next capture overwrites, and the sleep/wake trace recorded it as a success. During the
 * 2026-12-02..07 R2 credential outage every VM sleep lost its files and `ops_search_errors`
 * found nothing. Every degraded completion, failed capture and fallback sleep now writes one row.
 * Writes are best-effort and never throw (`persistError` is fail-silent).
 */
import type { Env } from '../env';
import { log } from '../lib/logger';
import { persistError } from './observability-errors';
import { sanitizeSnapshotDiagnosticText } from './secret-redaction';
import type { SessionSleepFallbackRecord } from './session-sleep-fallback-record';
import type {
  SessionSnapshotDegradation,
  SessionSnapshotManifest,
  SessionSnapshotStatus,
} from './session-snapshot-artifacts';

/** Skipped entries quoted in a degraded-snapshot error row. */
export const SESSION_SNAPSHOT_FAILURE_REPORT_MAX_SKIPPED = 5;

/** Degradations where a whole artifact (files or work tree) was not saved. */
const ARTIFACT_LOSS_DEGRADATIONS = new Set<SessionSnapshotDegradation>([
  'home-skipped',
  'wip-skipped',
  'wip-only',
  'transcript-only',
]);

interface SnapshotFailureIdentity {
  chatSessionId: string;
  workspaceId: string;
  nodeId: string | null;
  userId: string | null;
}

/** One row per degraded or failed completion; a complete snapshot writes nothing. */
export async function reportDegradedSessionSnapshot(
  env: Env,
  input: SnapshotFailureIdentity & {
    generation: string;
    status: SessionSnapshotStatus;
    degradation: SessionSnapshotDegradation;
    manifest: SessionSnapshotManifest;
  }
): Promise<void> {
  if (input.status === 'available' && input.degradation === 'none') return;
  const artifactLost =
    input.status === 'failed' || ARTIFACT_LOSS_DEGRADATIONS.has(input.degradation);
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: artifactLost ? 'error' : 'warn',
      message: `Session snapshot ${input.status} (${input.degradation})`,
      context: {
        event: 'session_snapshot.degraded',
        chatSessionId: input.chatSessionId,
        generation: input.generation,
        status: input.status,
        degradation: input.degradation,
        skippedCount: input.manifest.skipped.length,
        skipped: input.manifest.skipped
          .slice(0, SESSION_SNAPSHOT_FAILURE_REPORT_MAX_SKIPPED)
          .map((entry) => ({
            path: entry.path,
            reason: sanitizeSnapshotDiagnosticText(entry.reason),
          })),
        omittedCount: input.manifest.omittedCount ?? input.manifest.omitted?.length ?? 0,
        leftOutCount: input.manifest.leftOutCount ?? 0,
      },
      userId: input.userId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      sessionId: input.chatSessionId,
    },
    env
  );
}

/** A capture that failed outright (`POST /session-snapshot/failure`). */
export async function reportSessionSnapshotCaptureFailure(
  env: Env,
  input: SnapshotFailureIdentity & { generation: string; error: string }
): Promise<void> {
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: 'error',
      message: 'Session snapshot capture failed',
      context: {
        event: 'session_snapshot.capture_failed',
        chatSessionId: input.chatSessionId,
        generation: input.generation,
        error: sanitizeSnapshotDiagnosticText(input.error),
      },
      userId: input.userId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      sessionId: input.chatSessionId,
    },
    env
  );
}

/**
 * A fallback sleep released the workspace without a complete fresh snapshot: work since the
 * last complete snapshot may be lost. Logs (the previous `session_sleep.fallback_slept`
 * event, unchanged) and persists the same facts.
 */
export async function reportSessionSleepFallback(
  env: Env,
  input: SnapshotFailureIdentity & {
    record: SessionSleepFallbackRecord;
    generation: string | null;
  }
): Promise<void> {
  const point = input.record.recoveryPoint;
  const facts = {
    chatSessionId: input.chatSessionId,
    workspaceId: input.workspaceId,
    nodeId: input.nodeId,
    trigger: input.record.trigger,
    failedAttempts: input.record.failedAttempts,
    episodeStartedAt: input.record.episodeStartedAt,
    generation: input.generation,
    snapshotStatus: point?.snapshotStatus,
    degradation: point?.degradation,
    workingTreeSaved: point?.workingTreeSaved,
    homeSaved: point?.homeSaved,
  };
  log.warn('session_sleep.fallback_slept', facts);
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: 'error',
      message: 'Session slept without a complete snapshot (bounded sleep fallback)',
      context: {
        event: 'session_sleep.fallback_slept',
        ...facts,
        lastError: input.record.lastError
          ? sanitizeSnapshotDiagnosticText(input.record.lastError)
          : null,
      },
      userId: input.userId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      sessionId: input.chatSessionId,
    },
    env
  );
}
