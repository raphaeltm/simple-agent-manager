import { and, eq, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log, serializeError } from '../lib/logger';
import { sanitizeSnapshotDiagnosticText } from './secret-redaction';
import { deleteKeptSavesForChat, isSaveKept } from './session-kept-saves';
import { sleptFallbackRecord } from './session-sleep-episode';
import { abandonSessionSnapshotCapture } from './session-sleep-fallback-state';
import {
  askedByCurrentRuntime,
  assertAskedByCurrentRuntime,
  buildSessionSnapshotR2Key,
  type CompleteSessionSnapshotInput,
  sessionLifecycleError,
  type SessionSnapshotArtifact,
  type SessionSnapshotManifest,
} from './session-snapshot-artifacts';
import {
  deleteAbandonedSessionSnapshotObjects,
  sessionSnapshotCaptureKeys,
} from './session-snapshot-capture-cleanup';
import { resolveSessionSnapshotLimits } from './session-snapshot-limits';
import { scheduleSessionSnapshotSleep } from './session-snapshot-sleep-lifecycle';
import type { WorkspaceDeletionIdentity } from './workspace-deletion';

type Db = ReturnType<typeof drizzle<typeof schema>>;

function snapshotExpiry(now: Date, ttlDays: number): string {
  return new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

/** Explicit archive/delete is destructive: remove object state before metadata. */
export async function deleteSessionSnapshotState(
  db: Db,
  env: Env,
  chatSessionId: string,
  expected?: WorkspaceDeletionIdentity
): Promise<boolean> {
  const snapshot = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  if (!snapshot) return false;
  if (expected) {
    if (
      snapshot.recoveryWorkspaceId &&
      snapshot.recoveryWorkspaceId !== expected.workspaceId &&
      ['waking', 'restored'].includes(snapshot.recoveryStatus ?? '')
    )
      return false;
    if (
      snapshot.workspaceId !== expected.workspaceId ||
      snapshot.nodeId !== expected.nodeId ||
      snapshot.userId !== expected.userId ||
      snapshot.projectId !== expected.projectId ||
      chatSessionId !== expected.chatSessionId
    )
      return false;
    if (snapshot.cleanupIdentityJson) {
      let identity: Record<string, unknown>;
      try {
        identity = JSON.parse(snapshot.cleanupIdentityJson);
      } catch {
        return false;
      }
      if (
        !identity ||
        identity.workspaceId !== expected.workspaceId ||
        identity.nodeId !== expected.nodeId ||
        identity.userId !== expected.userId ||
        identity.nodeRuntimeIncarnationId !== expected.nodeRuntimeIncarnationId ||
        identity.workspaceGeneration !== (expected.workspaceGeneration ?? '')
      )
        return false;
    }
  }
  // Revoke only the captured row before external cleanup. A sibling handoff or
  // new capture must win its own CAS; immutable old object keys cannot revoke
  // successor metadata created while R2 deletion is suspended.
  const deleted = await db
    .delete(schema.sessionSnapshots)
    .where(
      and(
        eq(schema.sessionSnapshots.id, snapshot.id),
        eq(schema.sessionSnapshots.chatSessionId, chatSessionId),
        sql`${schema.sessionSnapshots.workspaceId} IS ${snapshot.workspaceId}`,
        sql`${schema.sessionSnapshots.nodeId} IS ${snapshot.nodeId}`,
        sql`${schema.sessionSnapshots.userId} IS ${snapshot.userId}`,
        sql`${schema.sessionSnapshots.projectId} IS ${snapshot.projectId}`,
        sql`${schema.sessionSnapshots.snapshotGeneration} IS ${snapshot.snapshotGeneration}`,
        sql`${schema.sessionSnapshots.captureGeneration} IS ${snapshot.captureGeneration}`,
        sql`${schema.sessionSnapshots.homeR2Key} IS ${snapshot.homeR2Key}`,
        sql`${schema.sessionSnapshots.wipR2Key} IS ${snapshot.wipR2Key}`,
        sql`${schema.sessionSnapshots.manifestR2Key} IS ${snapshot.manifestR2Key}`,
        sql`${schema.sessionSnapshots.cleanupIdentityJson} IS ${snapshot.cleanupIdentityJson}`,
        sql`${schema.sessionSnapshots.recoveryWorkspaceId} IS ${snapshot.recoveryWorkspaceId}`,
        sql`${schema.sessionSnapshots.recoveryStatus} IS ${snapshot.recoveryStatus}`,
        sql`${schema.sessionSnapshots.recoveryAttemptId} IS ${snapshot.recoveryAttemptId}`,
        sql`${schema.sessionSnapshots.restoredAt} IS ${snapshot.restoredAt}`
      )
    )
    .returning({ id: schema.sessionSnapshots.id });
  if (deleted.length !== 1) return false;

  const inFlightCaptureKeys = snapshot.captureGeneration
    ? sessionSnapshotCaptureKeys(env, chatSessionId, snapshot.captureGeneration)
    : [];
  const keys = [
    ...new Set(
      [
        snapshot.homeR2Key,
        snapshot.wipR2Key,
        snapshot.manifestR2Key,
        ...inFlightCaptureKeys,
      ].filter((key): key is string => Boolean(key))
    ),
  ];
  try {
    if (keys.length > 0) await env.R2.delete(keys);
  } catch (error) {
    // Retain retryable cleanup metadata after an object-store failure without
    // ever overwriting a capture/handoff that acquired this chat in the meantime.
    await db.insert(schema.sessionSnapshots).values(snapshot).onConflictDoNothing();
    throw error;
  }
  if (snapshot.projectId) {
    await deleteKeptSavesForChat(env, {
      chatSessionId,
      projectId: snapshot.projectId,
      userId: snapshot.userId,
    });
  }
  return true;
}

export async function completeSessionSnapshot(
  db: Db,
  env: Env,
  input: CompleteSessionSnapshotInput
): Promise<void> {
  if (
    (input.artifactSizes.homeBytes != null) !== Boolean(input.artifactSha256?.homeSha256) ||
    (input.artifactSizes.wipBytes != null) !== Boolean(input.artifactSha256?.wipSha256)
  ) {
    throw new Error('Snapshot artifact hashes must match the captured artifacts');
  }
  const current = await db
    .select({
      captureGeneration: schema.sessionSnapshots.captureGeneration,
      snapshotGeneration: schema.sessionSnapshots.snapshotGeneration,
      homeR2Key: schema.sessionSnapshots.homeR2Key,
      wipR2Key: schema.sessionSnapshots.wipR2Key,
      manifestR2Key: schema.sessionSnapshots.manifestR2Key,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId))
    .get();
  const captureGeneration = input.captureGeneration ?? current?.captureGeneration;
  if (!captureGeneration || captureGeneration !== current?.captureGeneration) {
    throw new Error('Snapshot capture generation is no longer current');
  }
  const homeR2Key =
    input.artifactSizes.homeBytes == null
      ? null
      : buildSessionSnapshotR2Key(env, input.chatSessionId, captureGeneration, 'home');
  const wipR2Key =
    input.artifactSizes.wipBytes == null
      ? null
      : buildSessionSnapshotR2Key(env, input.chatSessionId, captureGeneration, 'wip');
  const manifestR2Key = buildSessionSnapshotR2Key(
    env,
    input.chatSessionId,
    captureGeneration,
    'manifest'
  );
  const manifestJson = JSON.stringify(input.manifest);
  const completedAt = new Date();
  await env.R2.put(manifestR2Key, manifestJson, {
    httpMetadata: { contentType: 'application/json' },
  });

  const completed = await db
    .update(schema.sessionSnapshots)
    .set({
      agentSessionId: input.agentSessionId,
      runtime: input.runtime,
      status: input.status,
      degradation: input.degradation,
      homeR2Key,
      wipR2Key,
      manifestR2Key,
      snapshotGeneration: captureGeneration,
      captureGeneration: null,
      captureError: null,
      authorizedHomeBytes: null,
      authorizedHomeSha256: null,
      authorizedWipBytes: null,
      authorizedWipSha256: null,
      homeSha256: input.artifactSha256?.homeSha256 ?? null,
      wipSha256: input.artifactSha256?.wipSha256 ?? null,
      baseCommit: input.baseCommit,
      manifestJson,
      ...(input.quiesced && input.status === 'available' && input.degradation === 'none'
        ? {
            cleanupIdentityJson: sql`CASE WHEN json_valid(${schema.sessionSnapshots.cleanupIdentityJson})
              AND json_extract(${schema.sessionSnapshots.cleanupIdentityJson}, '$.snapshotGeneration') = ${captureGeneration}
              THEN json_set(${schema.sessionSnapshots.cleanupIdentityJson}, '$.quiesced', 1)
              ELSE ${schema.sessionSnapshots.cleanupIdentityJson} END`,
          }
        : {}),
      expiresAt: snapshotExpiry(completedAt, (await resolveSessionSnapshotLimits(env)).ttlDays),
      updatedAt: completedAt.toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.captureGeneration, captureGeneration),
        askedByCurrentRuntime(input),
        input.expectedStartupFailureIntentJson !== undefined
          ? sql`${schema.sessionSnapshots.startupFailureIntentJson} IS ${input.expectedStartupFailureIntentJson}`
          : undefined
      )
    );
  if (!(completed.meta.changes ?? 0)) {
    await assertAskedByCurrentRuntime(db, input);
    throw new Error('Snapshot completion lost its capture-generation claim');
  }

  // A wake that could not restore the replaced generation keeps it, so its work can be recovered.
  // If that cannot be read, leave the objects: unlike their storage cost, a deleted one is final.
  const replacedIsKept = await isSaveKept(
    env,
    input.chatSessionId,
    current?.snapshotGeneration
  ).catch((error) => {
    log.error('session_snapshot.replaced_objects_left', {
      chatSessionId: input.chatSessionId,
      generation: current?.snapshotGeneration,
      ...serializeError(error),
    });
    return true;
  });
  const oldKeys = [current?.homeR2Key, current?.wipR2Key, current?.manifestR2Key].filter(
    (key): key is string =>
      !replacedIsKept &&
      Boolean(key) &&
      key !== homeR2Key &&
      key !== wipR2Key &&
      key !== manifestR2Key
  );
  // A degraded completion can leave an artifact this generation uploaded
  // unrecorded (for example a HOME upload whose capture then failed). Nothing
  // references that object, so it goes with the replaced generation's keys.
  const unrecordedKeys = sessionSnapshotCaptureKeys(
    env,
    input.chatSessionId,
    captureGeneration,
    (['home', 'wip'] as const).filter((artifact) =>
      artifact === 'home' ? homeR2Key === null : wipR2Key === null
    )
  );
  await deleteAbandonedSessionSnapshotObjects(env, {
    chatSessionId: input.chatSessionId,
    generation: captureGeneration,
    keys: [...oldKeys, ...unrecordedKeys],
    keep: [homeR2Key, wipR2Key, manifestR2Key],
  });

  if (input.status === 'available' && input.degradation === 'none') {
    await scheduleSessionSnapshotSleep(db, env, input.chatSessionId, completedAt, {
      runtime: input.runtime,
    });
  }
}

export async function recordSessionSnapshotArtifactAuthorization(
  db: Db,
  input: {
    chatSessionId: string;
    generation: string;
    artifact: Exclude<SessionSnapshotArtifact, 'manifest'>;
    sizeBytes: number;
    sha256: string;
  }
): Promise<boolean> {
  const values =
    input.artifact === 'home'
      ? {
          authorizedHomeBytes: input.sizeBytes,
          authorizedHomeSha256: input.sha256.toLowerCase(),
        }
      : {
          authorizedWipBytes: input.sizeBytes,
          authorizedWipSha256: input.sha256.toLowerCase(),
        };
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      ...values,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.captureGeneration, input.generation)
      )
    );
  return (result.meta.changes ?? 0) > 0;
}

export async function recordSessionSnapshotCaptureFailure(
  db: Db,
  env: Env,
  input: {
    chatSessionId: string;
    generation: string;
    error: string;
    now?: Date;
  }
): Promise<boolean> {
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      captureError: sessionLifecycleError(env, input.error),
      updatedAt: (input.now ?? new Date()).toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.captureGeneration, input.generation)
      )
    );
  const recorded = (result.meta.changes ?? 0) > 0;
  if (recorded) {
    // A failed capture never calls /complete, so whatever it uploaded is
    // abandoned. Its manifest key is left alone: the final-snapshot wait may
    // still complete this generation as a transcript-only snapshot, which
    // writes that manifest.
    await deleteAbandonedSessionSnapshotObjects(env, {
      chatSessionId: input.chatSessionId,
      generation: input.generation,
      keys: sessionSnapshotCaptureKeys(env, input.chatSessionId, input.generation, ['home', 'wip']),
    });
  }
  return recorded;
}

export async function recordSessionSnapshotProgress(
  db: Db,
  input: {
    chatSessionId: string;
    generation: string;
    now?: Date;
  }
): Promise<boolean> {
  const result = await db
    .update(schema.sessionSnapshots)
    .set({
      updatedAt: (input.now ?? new Date()).toISOString(),
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.captureGeneration, input.generation)
      )
    );
  return (result.meta.changes ?? 0) > 0;
}

/**
 * End a capture generation that failed or stopped making progress. With no completed
 * generation to fall back on, it completes as a `transcript-only` marker. A completed
 * generation that already records a Git commit or artifacts is never replaced by that
 * marker — replacing it would delete the only recovery point the bounded sleep fallback
 * (`session-sleep-recovery-point.ts`) could use — so the stalled capture is abandoned
 * instead and its late callbacks get 409. Returns which happened, or null when the
 * generation was no longer current.
 */
export async function completeActiveSessionSnapshotAsDegraded(
  db: Db,
  env: Env,
  input: {
    workspaceId: string;
    chatSessionId: string;
    agentSessionId: string | null;
    runtime: string;
    captureGeneration: string;
    reason: string;
    agentType?: string;
    acpSessionId?: string;
  }
): Promise<'degraded' | 'abandoned' | null> {
  const current = await db
    .select({
      captureGeneration: schema.sessionSnapshots.captureGeneration,
      snapshotGeneration: schema.sessionSnapshots.snapshotGeneration,
      status: schema.sessionSnapshots.status,
      baseCommit: schema.sessionSnapshots.baseCommit,
      homeR2Key: schema.sessionSnapshots.homeR2Key,
      wipR2Key: schema.sessionSnapshots.wipR2Key,
    })
    .from(schema.sessionSnapshots)
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.captureGeneration, input.captureGeneration)
      )
    )
    .get();
  if (!current) return null;
  const completedGenerationHasRecoveryState =
    Boolean(current.snapshotGeneration) &&
    (current.status === 'available' || current.status === 'degraded') &&
    Boolean(current.baseCommit || current.homeR2Key || current.wipR2Key);
  if (completedGenerationHasRecoveryState) {
    const abandoned = await abandonSessionSnapshotCapture(db, env, {
      chatSessionId: input.chatSessionId,
      generation: input.captureGeneration,
    });
    return abandoned ? 'abandoned' : null;
  }

  const reason = sessionLifecycleError(env, input.reason);
  const createdAt = new Date().toISOString();
  const manifest: SessionSnapshotManifest = {
    version: 1,
    chatSessionId: input.chatSessionId,
    workspaceId: input.workspaceId,
    agentSessionId: input.agentSessionId ?? undefined,
    status: 'degraded',
    degradation: 'transcript-only',
    skipped: [{ path: 'workspace-snapshot', reason }],
    artifacts: {},
    createdAt,
  };

  await completeSessionSnapshot(db, env, {
    workspaceId: input.workspaceId,
    chatSessionId: input.chatSessionId,
    agentSessionId: input.agentSessionId,
    runtime: input.runtime,
    baseCommit: null,
    captureGeneration: input.captureGeneration,
    status: 'degraded',
    degradation: 'transcript-only',
    manifest,
    artifactSizes: {},
  });
  return 'degraded';
}

export async function getRestorableSessionSnapshot(
  db: Db,
  chatSessionId: string,
  now = new Date(),
  options: { includeIncomplete?: boolean } = {}
): Promise<schema.SessionSnapshot | null> {
  const rows = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .limit(1);
  const snapshot = rows[0];
  if (!snapshot) return null;
  // Stopping roll-forward needs the retained ownership/claim even when no backup remains.
  if (options.includeIncomplete) return snapshot;
  if (Date.parse(snapshot.expiresAt) <= now.getTime()) {
    return { ...snapshot, status: 'expired' };
  }
  if (
    snapshot.status !== 'available' &&
    snapshot.status !== 'degraded' &&
    !sleptFallbackRecord(snapshot)
  ) {
    return null;
  }
  return snapshot;
}

export async function recordSessionSnapshotRestoreResult(
  db: Db,
  env: Env,
  input: {
    chatSessionId: string;
    status: string;
    message: string | null;
  }
): Promise<void> {
  const restoreMessage = sanitizeSessionLifecycleMessage(env, input.message);
  await db
    .update(schema.sessionSnapshots)
    .set({
      restoreStatus: input.status,
      restoreMessage,
      restoredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId));
}

/**
 * Make text from a VM agent, or from an internal failure, safe to store and to show in a
 * chat: control characters become spaces, secret shapes are redacted, and the result is
 * bounded like every lifecycle error. Used for restore results and for the error a sleep
 * fallback notice quotes.
 */
export function sanitizeSessionLifecycleMessage(env: Env, message: string | null): string | null {
  if (message === null) return null;
  const withoutControls = Array.from(message, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : character;
  }).join('');
  return sessionLifecycleError(env, sanitizeSnapshotDiagnosticText(withoutControls));
}
