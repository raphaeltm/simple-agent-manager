import { and, eq, inArray, isNull, not, or, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { ulid } from '../lib/ulid';
import { errors } from '../middleware/error';
import { startupFailureSleepSnapshotOwnershipSql } from './instant-startup-sleep-ownership';
import {
  askedByCurrentRuntime,
  assertAskedByCurrentRuntime,
  buildSessionSnapshotR2Key,
  type PrepareSessionSnapshotInput,
  runtimeWasReplaced,
  type SessionSnapshotArtifact,
} from './session-snapshot-artifacts';
import {
  deleteAbandonedSessionSnapshotObjects,
  sessionSnapshotCaptureKeys,
} from './session-snapshot-capture-cleanup';
import {
  resolveSessionSnapshotConfig,
  resolveSessionSnapshotLimits,
  type SessionSnapshotConfig,
} from './session-snapshot-limits';
import { ensureUnhealthyNodeSleepPlaceholder } from './session-snapshot-unhealthy-guard';

type Db = ReturnType<typeof drizzle<typeof schema>>;

function snapshotExpiry(now: Date, ttlDays: number): string {
  return new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

export async function prepareSessionSnapshot(
  db: Db,
  env: Env,
  input: PrepareSessionSnapshotInput
): Promise<{
  snapshotId: string;
  generation: string;
  expiresAt: string;
  keys: Record<SessionSnapshotArtifact, string>;
  config: SessionSnapshotConfig;
}> {
  const runtimeContractJson = await snapshotRuntimeContract(db, input);
  const config = await resolveSessionSnapshotConfig(env);
  const now = new Date();
  const expiresAt = snapshotExpiry(now, config.ttlDays);
  const generation = ulid();
  const cleanupIdentityJson = await snapshotCleanupIdentity(db, input, generation);
  const keys = {
    home: buildSessionSnapshotR2Key(env, input.chatSessionId, generation, 'home'),
    wip: buildSessionSnapshotR2Key(env, input.chatSessionId, generation, 'wip'),
    manifest: buildSessionSnapshotR2Key(env, input.chatSessionId, generation, 'manifest'),
  };

  const existing = await db
    .select({
      id: schema.sessionSnapshots.id,
      workspaceId: schema.sessionSnapshots.workspaceId,
      nodeId: schema.sessionSnapshots.nodeId,
      agentSessionId: schema.sessionSnapshots.agentSessionId,
      startupFailureIntentJson: schema.sessionSnapshots.startupFailureIntentJson,
      status: schema.sessionSnapshots.status,
      sleepStatus: schema.sessionSnapshots.sleepStatus,
      sleepingAt: schema.sessionSnapshots.sleepingAt,
      captureGeneration: schema.sessionSnapshots.captureGeneration,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId))
    .limit(1);

  const snapshotId = existing[0]?.id || ulid();
  const row = {
    id: snapshotId,
    startupFailureIntentJson:
      existing[0]?.workspaceId === input.workspaceId &&
      existing[0]?.nodeId === input.nodeId &&
      existing[0]?.agentSessionId === input.agentSessionId
        ? existing[0]?.startupFailureIntentJson
        : null,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    nodeId: input.nodeId,
    userId: input.userId,
    chatSessionId: input.chatSessionId,
    agentSessionId: input.agentSessionId,
    runtime: input.runtime,
    status: 'pending',
    degradation: 'none',
    homeR2Key: keys.home,
    wipR2Key: keys.wip,
    manifestR2Key: keys.manifest,
    baseCommit: null,
    expiresAt,
    runtimeContractJson,
    cleanupIdentityJson,
    manifestJson: null,
    restoreStatus: null,
    restoreMessage: null,
    restoredAt: null,
    sleepingAt: null,
    recoveryStatus: null,
    recoveryTaskId: null,
    recoveryWorkspaceId: null,
    recoveryAttempts: 0,
    recoveryFailedAt: null,
    recoveryError: null,
    recoveryClaimedAt: null,
    snapshotGeneration: null,
    captureGeneration: generation,
    captureBudgetBytes: config.totalBudgetBytes,
    captureError: null,
    authorizedHomeBytes: null,
    authorizedHomeSha256: null,
    authorizedWipBytes: null,
    authorizedWipSha256: null,
    homeSha256: null,
    wipSha256: null,
    updatedAt: now.toISOString(),
  } satisfies schema.NewSessionSnapshot;

  if (existing[0]) {
    const current = existing[0];
    if (
      current.sleepingAt ||
      current.sleepStatus === 'sleeping' ||
      current.sleepStatus === 'stopping'
    ) {
      throw errors.conflict('Snapshot capture cannot start after sleep teardown was claimed');
    }
    const captureAllowed = and(
      eq(schema.sessionSnapshots.id, snapshotId),
      askedByCurrentRuntime(input),
      sql`CASE WHEN ${schema.sessionSnapshots.startupFailureIntentJson} IS NOT NULL
          AND (${sql.raw(startupFailureSleepSnapshotOwnershipSql('session_snapshots'))})
          THEN ${schema.sessionSnapshots.workspaceId} IS ${input.workspaceId}
            AND ${schema.sessionSnapshots.nodeId} IS ${input.nodeId}
            AND ${schema.sessionSnapshots.agentSessionId} IS ${input.agentSessionId}
          ELSE 1 END`,
      current.startupFailureIntentJson === null
        ? isNull(schema.sessionSnapshots.startupFailureIntentJson)
        : eq(schema.sessionSnapshots.startupFailureIntentJson, current.startupFailureIntentJson),
      isNull(schema.sessionSnapshots.sleepingAt),
      or(
        isNull(schema.sessionSnapshots.sleepStatus),
        inArray(schema.sessionSnapshots.sleepStatus, CAPTURE_ALLOWED_SLEEP_STATUSES)
      ),
      // Compare-and-swap on the capture this prepare replaces. If a completion
      // or another prepare moved the row since the read, overwriting it would
      // clobber a just-completed snapshot, and the superseded-capture cleanup
      // below would then delete that snapshot's objects.
      current.captureGeneration === null
        ? isNull(schema.sessionSnapshots.captureGeneration)
        : eq(schema.sessionSnapshots.captureGeneration, current.captureGeneration)
    );
    if (current.status === 'available' || current.status === 'degraded') {
      // A checkpoint upload is not the current snapshot until completion
      // certifies it. Preserve the last complete generation and lifecycle state
      // so an interrupted capture cannot make a sleeping session unwakeable.
      const result = await db
        .update(schema.sessionSnapshots)
        .set({
          workspaceId: input.workspaceId,
          nodeId: input.nodeId,
          projectId: input.projectId,
          userId: input.userId,
          agentSessionId: input.agentSessionId,
          runtime: input.runtime,
          runtimeContractJson,
          startupFailureIntentJson: row.startupFailureIntentJson,
          cleanupIdentityJson,
          captureGeneration: generation,
          captureBudgetBytes: config.totalBudgetBytes,
          captureError: null,
          authorizedHomeBytes: null,
          authorizedHomeSha256: null,
          authorizedWipBytes: null,
          authorizedWipSha256: null,
          updatedAt: now.toISOString(),
        })
        .where(captureAllowed);
      if ((result.meta.changes ?? 0) === 0) {
        await assertAskedByCurrentRuntime(db, input);
        throw errors.conflict(await lostCaptureRaceMessage(db, snapshotId));
      }
    } else {
      const result = await db.update(schema.sessionSnapshots).set(row).where(captureAllowed);
      if ((result.meta.changes ?? 0) === 0) {
        await assertAskedByCurrentRuntime(db, input);
        throw errors.conflict(await lostCaptureRaceMessage(db, snapshotId));
      }
    }
    if (current.captureGeneration && current.captureGeneration !== generation) {
      await deleteSupersededCapture(db, env, input.chatSessionId, current.captureGeneration);
    }
  } else {
    const insert = db
      .insert(schema.sessionSnapshots)
      .values({ ...row, createdAt: now.toISOString() });
    const asked = askedByCurrentRuntime(input);
    if (asked) {
      // An insert takes no condition: the same transaction takes the row back when the runtime that
      // asks was replaced.
      const [, takenBack] = await db.batch([
        insert,
        db
          .delete(schema.sessionSnapshots)
          .where(and(eq(schema.sessionSnapshots.id, snapshotId), not(asked))),
      ]);
      if ((takenBack.meta.changes ?? 0) > 0) throw runtimeWasReplaced(input);
    } else {
      await insert;
    }
  }

  return { snapshotId, generation, expiresAt, keys, config };
}

const CAPTURE_ALLOWED_SLEEP_STATUSES = ['scheduled', 'failed', 'preparing'];

/** Names which race a prepare lost, for the capture failure it reports. */
async function lostCaptureRaceMessage(db: Db, snapshotId: string): Promise<string> {
  const row = await db
    .select({
      sleepingAt: schema.sessionSnapshots.sleepingAt,
      sleepStatus: schema.sessionSnapshots.sleepStatus,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.id, snapshotId))
    .get();
  const teardownClaimed =
    Boolean(row?.sleepingAt) ||
    (row?.sleepStatus != null && !CAPTURE_ALLOWED_SLEEP_STATUSES.includes(row.sleepStatus));
  return teardownClaimed
    ? 'Snapshot capture lost the sleep teardown race'
    : 'Snapshot capture lost a race with a concurrent capture or completion';
}

/**
 * The capture generation this prepare replaced can no longer complete (its
 * /complete is rejected as not current), so its uploads are abandoned. The
 * row's recorded keys are re-read after the replacement and always kept: they
 * belong to the completed snapshot, including the case where the superseded
 * capture completed between the read and the replacement.
 */
async function deleteSupersededCapture(
  db: Db,
  env: Env,
  chatSessionId: string,
  supersededGeneration: string
): Promise<void> {
  const recorded = await db
    .select({
      homeR2Key: schema.sessionSnapshots.homeR2Key,
      wipR2Key: schema.sessionSnapshots.wipR2Key,
      manifestR2Key: schema.sessionSnapshots.manifestR2Key,
    })
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, chatSessionId))
    .get();
  await deleteAbandonedSessionSnapshotObjects(env, {
    chatSessionId,
    generation: supersededGeneration,
    keys: sessionSnapshotCaptureKeys(env, chatSessionId, supersededGeneration),
    keep: [recorded?.homeR2Key, recorded?.wipR2Key, recorded?.manifestR2Key],
  });
}

/**
 * Establishes the D1 lifecycle lock row before a first checkpoint exists.
 * Explicit/task-completion sleep can therefore claim the session while an
 * idle checkpoint is still running (or before the idle callback arrives).
 * The placeholder generation is never restorable and writes no R2 objects.
 */
export async function ensureSessionSnapshotForSleep(
  db: Db,
  env: Env,
  input: PrepareSessionSnapshotInput,
  options: { expectedNodeId?: string } = {}
): Promise<boolean> {
  const runtimeContractJson = await snapshotRuntimeContract(db, input);
  const now = new Date();
  const placeholderGeneration = ulid();
  const cleanupIdentityJson = await snapshotCleanupIdentity(db, input, placeholderGeneration);
  const row = {
    id: ulid(),
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    nodeId: input.nodeId,
    userId: input.userId,
    chatSessionId: input.chatSessionId,
    agentSessionId: input.agentSessionId,
    runtime: input.runtime,
    status: 'pending',
    degradation: 'none',
    runtimeContractJson,
    cleanupIdentityJson,
    manifestR2Key: buildSessionSnapshotR2Key(
      env,
      input.chatSessionId,
      placeholderGeneration,
      'manifest'
    ),
    expiresAt: snapshotExpiry(now, (await resolveSessionSnapshotLimits(env)).ttlDays),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  if (options.expectedNodeId) {
    return ensureUnhealthyNodeSleepPlaceholder(env, row, options.expectedNodeId);
  }
  const persisted = await db
    .insert(schema.sessionSnapshots)
    .values(row)
    .onConflictDoUpdate({
      target: schema.sessionSnapshots.chatSessionId,
      // Recovery can move a conversation to a replacement workspace. Refresh
      // only ownership/routing metadata here: the last verified generation and
      // all sleep/recovery lifecycle state remain authoritative until the final
      // capture replaces them.
      set: {
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        nodeId: input.nodeId,
        userId: input.userId,
        agentSessionId: input.agentSessionId,
        runtime: input.runtime,
        startupFailureIntentJson: sql`CASE WHEN
          ${schema.sessionSnapshots.workspaceId} IS ${input.workspaceId} AND
          ${schema.sessionSnapshots.nodeId} IS ${input.nodeId} AND
          ${schema.sessionSnapshots.agentSessionId} IS ${input.agentSessionId}
          THEN ${schema.sessionSnapshots.startupFailureIntentJson} ELSE NULL END`,
        runtimeContractJson: sql`COALESCE(${runtimeContractJson}, ${schema.sessionSnapshots.runtimeContractJson})`,
        updatedAt: now.toISOString(),
      },
      setWhere: and(
        eq(schema.sessionSnapshots.userId, input.userId),
        sql`CASE WHEN ${schema.sessionSnapshots.startupFailureIntentJson} IS NOT NULL
          AND ${schema.sessionSnapshots.sleepingAt} IS NULL
          AND (${sql.raw(startupFailureSleepSnapshotOwnershipSql('session_snapshots'))})
          THEN ${schema.sessionSnapshots.workspaceId} IS ${input.workspaceId}
            AND ${schema.sessionSnapshots.nodeId} IS ${input.nodeId}
            AND ${schema.sessionSnapshots.agentSessionId} IS ${input.agentSessionId}
          ELSE 1 END`,
        input.projectId === null
          ? isNull(schema.sessionSnapshots.projectId)
          : eq(schema.sessionSnapshots.projectId, input.projectId)
      ),
    })
    .returning({ id: schema.sessionSnapshots.id })
    .get();
  if (!persisted) throw new Error('Session snapshot ownership conflict');
  return true;
}

async function snapshotRuntimeContract(
  db: Db,
  input: PrepareSessionSnapshotInput
): Promise<string | null> {
  if (!input.agentSessionId) return null;
  const row = await db
    .select({ runtimeContractJson: schema.agentSessions.runtimeContractJson })
    .from(schema.agentSessions)
    .where(
      and(
        eq(schema.agentSessions.id, input.agentSessionId),
        eq(schema.agentSessions.workspaceId, input.workspaceId),
        eq(schema.agentSessions.userId, input.userId)
      )
    )
    .get();
  return row?.runtimeContractJson ?? null;
}

/** Capture immutable source identity; old checkpoints cannot authorize a successor's cleanup. */
async function snapshotCleanupIdentity(
  db: Db,
  input: PrepareSessionSnapshotInput,
  snapshotGeneration: string
): Promise<string | null> {
  const row = await db
    .select({
      nodeId: schema.workspaces.nodeId,
      workspaceGeneration: schema.workspaces.evictionGeneration,
      nodeRuntimeIncarnationId: schema.nodes.runtimeIncarnationId,
      nodeUserId: schema.nodes.userId,
      userId: schema.workspaces.userId,
    })
    .from(schema.workspaces)
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .where(eq(schema.workspaces.id, input.workspaceId))
    .get();
  if (
    !row ||
    row.nodeId !== input.nodeId ||
    row.userId !== input.userId ||
    row.nodeUserId !== input.userId ||
    !row.nodeRuntimeIncarnationId
  )
    return null;
  return JSON.stringify({
    snapshotGeneration,
    workspaceId: input.workspaceId,
    nodeId: row.nodeId,
    userId: row.userId,
    workspaceGeneration: row.workspaceGeneration ?? '',
    nodeRuntimeIncarnationId: row.nodeRuntimeIncarnationId,
  });
}
