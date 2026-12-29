/**
 * What the vm-agent's `restoreSessionSnapshot`
 * (`packages/vm-agent/internal/server/session_snapshot_restore.go`) receives when it
 * wakes a sleeping chat: `GET /api/workspaces/:id/session-snapshot/restore`.
 *
 * After a bounded sleep fallback the saved agent context is older than the
 * conversation, because the session kept going after its recovery point was captured.
 * So the response leaves the manifest's `acpSessionId` out. The vm-agent still restores
 * the files and the Git state, but `snapshotHarnessResumeIdentity` then finds no
 * resumable agent context, the restore reports `degraded`, and `startSamAwareAgentSession`
 * starts the agent fresh with the fallback wake prompt instead of loading the stale
 * session. Every deployed vm-agent already handles a manifest without an agent session
 * this way, and reads the resume identity only from this response, so no agent upgrade
 * is needed.
 */
import type * as schema from '../db/schema';
import type { Env } from '../env';
import { sleptFallbackRecord } from './session-sleep-episode';
import {
  requireReadableHomeCompression,
  sessionSnapshotCompressionConfig,
} from './session-snapshot-compression';
import { resolveSessionSnapshotRestoreConfig } from './session-snapshot-limits';

type RestoreArtifact = 'home' | 'wip' | 'manifest';

/**
 * Why a restore is unavailable when a bounded sleep fallback recorded no recovery point. The
 * vm-agent echoes it back with `status: 'transcript-replay'`, and the VM wake bootstrap
 * (`snapshotRestoreOutcome` in `agent-session-bootstrap.ts`) starts the agent fresh from the
 * transcript only for this reason. Shared contract: `tests/fixtures/session-snapshot-restore-transcript-only-v1.json`.
 */
export const TRANSCRIPT_ONLY_SLEEP_FALLBACK_REASON = 'transcript_only_sleep_fallback';

function restoreManifest(snapshot: schema.SessionSnapshot): unknown {
  if (!snapshot.manifestJson) return null;
  const manifest: unknown = JSON.parse(snapshot.manifestJson);
  if (
    !sleptFallbackRecord(snapshot) ||
    typeof manifest !== 'object' ||
    manifest === null ||
    Array.isArray(manifest)
  ) {
    return manifest;
  }
  const withoutAgentSession: Record<string, unknown> = { ...manifest };
  delete withoutAgentSession.acpSessionId;
  return withoutAgentSession;
}

export async function sessionSnapshotRestoreResponse(
  env: Env,
  workspaceId: string,
  chatSessionId: string,
  snapshot: schema.SessionSnapshot,
  /** The HOME compression the calling agent can read; undefined for an older agent. */
  agentReadsHomeCompression: string | undefined
) {
  const fallback = sleptFallbackRecord(snapshot);
  if (fallback && !fallback.recoveryPoint) {
    return { available: false, reason: TRANSCRIPT_ONLY_SLEEP_FALLBACK_REASON };
  }
  const manifest = restoreManifest(snapshot);
  if (snapshot.homeR2Key) requireReadableHomeCompression(manifest, agentReadsHomeCompression);
  const artifactPath = (artifact: RestoreArtifact) =>
    `/api/workspaces/${workspaceId}/session-snapshot/artifacts/${artifact}?chatSessionId=${encodeURIComponent(chatSessionId)}`;
  return {
    available: true,
    status: snapshot.status,
    degradation: snapshot.degradation,
    baseCommit: snapshot.baseCommit,
    manifest,
    config: {
      ...(await resolveSessionSnapshotRestoreConfig(env, snapshot)),
      ...(await sessionSnapshotCompressionConfig(env)),
    },
    download: {
      home: snapshot.homeR2Key ? artifactPath('home') : null,
      wip: snapshot.wipR2Key ? artifactPath('wip') : null,
      manifest: artifactPath('manifest'),
    },
  };
}
