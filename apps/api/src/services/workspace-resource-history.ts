import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { storeNetworkAudit } from './network-audit';
import {
  assertFiniteInteger,
  assertFiniteMetric,
  assertWorkspaceResourceUploadMetadata,
  boundedJsonStringify,
  metadataMaxBytes,
  validateWorkspaceResourceChunkBytes,
  WORKSPACE_RESOURCE_STORAGE_FORMAT,
  type WorkspaceResourceUploadBody,
} from './workspace-resource-codec';
import { chunkSummary, mergeNetworkSummary } from './workspace-resource-network';
import { MS_PER_DAY, retentionDays } from './workspace-resource-retention';
import { buildStoredRollupJson } from './workspace-resource-rollup';
import {
  buildR2Key,
  loadWorkspaceForUpload,
  normalizeNullable,
  resourceScopeKey,
  summaryIdFor,
  validateWorkspaceUploadIdentity,
} from './workspace-resource-scope';

export {
  getWorkspaceResourceUploadMaxBytes,
  type ResourceSamplePoint,
  type ResourceToolSpan,
  WORKSPACE_RESOURCE_STORAGE_FORMAT,
  type WorkspaceResourceChunkPayload,
  type WorkspaceResourceSummaryPayload,
  type WorkspaceResourceUploadBody,
} from './workspace-resource-codec';
export {
  downsamplePreservingSpikes,
  getWorkspaceResourceHistory,
  type PublicWorkspaceResourceChunk,
  type PublicWorkspaceResourceSummary,
  readChunkPayload,
  type WorkspaceResourceHistoryResponse,
} from './workspace-resource-read';
export {
  deleteWorkspaceResourceHistoryObjectsForProject,
  deleteWorkspaceResourceHistoryObjectsForWorkspace,
  runWorkspaceResourceHistoryCleanup,
  type WorkspaceResourceCleanupStats,
  type WorkspaceResourceObjectCleanupStats,
} from './workspace-resource-retention';
export { WORKSPACE_UPLOAD_CONTEXT_QUERY } from './workspace-resource-scope';

export async function storeWorkspaceResourceChunk(
  env: Env,
  projectId: string,
  body: WorkspaceResourceUploadBody,
  uploadedByNodeId: string | null
): Promise<{ summaryId: string; chunkId: string; idempotent: boolean }> {
  const workspaceId = body.workspaceId.trim();
  if (!workspaceId) throw errors.badRequest('workspaceId is required');

  const requestedSessionId = normalizeNullable(body.sessionId);
  const requestedTaskId = normalizeNullable(body.taskId);
  const workspace = await loadWorkspaceForUpload(
    env,
    projectId,
    workspaceId,
    requestedSessionId,
    requestedTaskId
  );
  const nodeId = validateWorkspaceUploadIdentity(workspace, body, uploadedByNodeId);
  assertWorkspaceResourceUploadMetadata(body);
  const { bytes, actualSha, compressedBytes, uncompressedBytes, payload, networkAudit } =
    await validateWorkspaceResourceChunkBytes(env, body);

  const db = drizzle(env.DATABASE, { schema });
  const now = Date.now();
  const expiresAt = now + retentionDays(env, 'raw') * MS_PER_DAY;
  const sessionId = requestedSessionId ?? workspace.chat_session_id;
  const taskId = workspace.resolved_task_id;
  const scopeKey = resourceScopeKey({ sessionId, taskId });
  const summaryId = summaryIdFor({ projectId, workspaceId, sessionId, taskId });
  const chunkScope = scopeKey.replaceAll('/', ':');
  const chunkId = `wrchunk:${projectId}:${workspaceId}:${chunkScope}:${body.sourceVersion}:${body.chunkSequence}`;
  // The audit has independent retention. If its write failed after the resource
  // commit, retry it for the same chunk without applying the byte delta twice.
  const saveAudit = async ({ startedAt, endedAt }: { startedAt: number; endedAt: number }) => {
    if (networkAudit == null) return;
    await storeNetworkAudit(
      env,
      {
        projectId,
        workspaceId,
        sessionId,
        taskId,
        chunkId,
        startedAt,
        endedAt,
      },
      networkAudit
    );
  };
  const r2Key = `${buildR2Key({
    projectId,
    workspaceId,
    scopeKey,
    sourceVersion: body.sourceVersion,
    chunkSequence: body.chunkSequence,
  })}.${crypto.randomUUID()}`;
  const existing = await db
    .select({
      id: schema.workspaceResourceChunks.id,
      startedAt: schema.workspaceResourceChunks.startedAt,
      endedAt: schema.workspaceResourceChunks.endedAt,
      sha256: schema.workspaceResourceChunks.sha256,
      summaryId: schema.workspaceResourceChunks.summaryId,
    })
    .from(schema.workspaceResourceChunks)
    .where(eq(schema.workspaceResourceChunks.id, chunkId))
    .get();
  if (existing) {
    if (existing.sha256 !== actualSha) {
      throw errors.conflict(
        'Resource history chunk identity already exists with a different checksum'
      );
    }
    await saveAudit(existing);
    return {
      summaryId: existing.summaryId ?? summaryId,
      chunkId: existing.id,
      idempotent: true,
    };
  }

  await env.PROJECT_DATA_ARCHIVE_R2.put(r2Key, bytes, {
    httpMetadata: { contentType: 'application/gzip' },
    customMetadata: {
      projectId,
      workspaceId,
      sha256: actualSha,
      storageFormat: WORKSPACE_RESOURCE_STORAGE_FORMAT,
    },
  });

  let r2ObjectIndexed = false;
  let batchAttempted = false;
  let batchCompleted = false;
  try {
    const maxMetadataBytes = metadataMaxBytes(env);
    const completeness = { ...body.completeness };
    delete completeness.networkAudit;
    const completenessJson = boundedJsonStringify(completeness, 'completeness', maxMetadataBytes);
    const summaryJson = boundedJsonStringify(
      chunkSummary(body.summary, payload.samples),
      'summary',
      maxMetadataBytes
    );
    const agentProfileId = workspace.agent_profile_id;
    const skillId = workspace.skill_id;
    const agentType = workspace.agent_type;
    const runtime = normalizeNullable(body.runtime) ?? 'vm';
    const memoryWorkingSetMeanBytes = assertFiniteMetric(
      body.summary.memoryWorkingSetMeanBytes,
      'summary.memoryWorkingSetMeanBytes'
    );
    const memoryWorkingSetPeakBytes = assertFiniteMetric(
      body.summary.memoryWorkingSetPeakBytes,
      'summary.memoryWorkingSetPeakBytes'
    );
    const memoryWorkingSetSampleCount =
      memoryWorkingSetMeanBytes == null
        ? 0
        : (assertFiniteMetric(
            body.summary.memoryWorkingSetSampleCount,
            'summary.memoryWorkingSetSampleCount'
          ) ?? body.sampleCount);
    assertFiniteInteger(memoryWorkingSetSampleCount, 'summary.memoryWorkingSetSampleCount');
    if (memoryWorkingSetSampleCount > body.sampleCount) {
      throw errors.badRequest('summary.memoryWorkingSetSampleCount cannot exceed sampleCount');
    }
    const values = {
      id: summaryId,
      projectId,
      workspaceId,
      sessionId,
      taskId,
      nodeId,
      agentProfileId,
      skillId,
      agentType,
      runtime,
      sourceVersion: body.sourceVersion,
      startedAt: body.startedAt,
      endedAt: body.endedAt,
      sampleCount: body.sampleCount,
      gapCount: body.gapCount ?? 0,
      cpuMeanMillis: assertFiniteMetric(body.summary.cpuMeanMillis, 'summary.cpuMeanMillis'),
      cpuPeakMillis: assertFiniteMetric(body.summary.cpuPeakMillis, 'summary.cpuPeakMillis'),
      memoryMeanBytes: assertFiniteMetric(body.summary.memoryMeanBytes, 'summary.memoryMeanBytes'),
      memoryPeakBytes: assertFiniteMetric(body.summary.memoryPeakBytes, 'summary.memoryPeakBytes'),
      memoryKernelPeakBytes: assertFiniteMetric(
        body.summary.memoryKernelPeakBytes,
        'summary.memoryKernelPeakBytes'
      ),
      memoryWorkingSetMeanBytes,
      memoryWorkingSetPeakBytes,
      memoryWorkingSetSampleCount,
      ioReadBytes: assertFiniteMetric(body.summary.ioReadBytes, 'summary.ioReadBytes'),
      ioWriteBytes: assertFiniteMetric(body.summary.ioWriteBytes, 'summary.ioWriteBytes'),
      oomCount: Math.trunc(assertFiniteMetric(body.summary.oomCount, 'summary.oomCount') ?? 0),
      toolSpanCount: body.toolSpanCount ?? 0,
      completenessJson,
      summaryJson,
      firstChunkId: chunkId,
      latestChunkId: chunkId,
      createdAt: now,
      updatedAt: now,
    };

    // Both statements run in one D1 transaction. The summary delta is gated
    // on the chunk identity being absent, including the UPSERT conflict path.
    // Summary first preserves the chunk's immediate foreign-key constraint.
    const summaryWrite = db
      .insert(schema.workspaceResourceSummaries)
      .values(values)
      .onConflictDoUpdate({
        target: schema.workspaceResourceSummaries.id,
        setWhere: sql`NOT EXISTS (SELECT 1 FROM ${schema.workspaceResourceChunks} WHERE ${schema.workspaceResourceChunks.id} = ${chunkId})`,
        set: {
          sessionId,
          taskId,
          nodeId,
          agentProfileId,
          skillId,
          agentType,
          runtime,
          sourceVersion: body.sourceVersion,
          startedAt: sql`MIN(${schema.workspaceResourceSummaries.startedAt}, ${body.startedAt})`,
          endedAt: body.endedAt,
          sampleCount: sql`${schema.workspaceResourceSummaries.sampleCount} + ${body.sampleCount}`,
          gapCount: sql`${schema.workspaceResourceSummaries.gapCount} + ${body.gapCount ?? 0}`,
          cpuMeanMillis:
            values.cpuMeanMillis == null
              ? schema.workspaceResourceSummaries.cpuMeanMillis
              : sql`CASE
                WHEN ${schema.workspaceResourceSummaries.cpuMeanMillis} IS NULL THEN ${values.cpuMeanMillis}
                ELSE (
                  (${schema.workspaceResourceSummaries.cpuMeanMillis} * ${schema.workspaceResourceSummaries.sampleCount}) +
                  (${values.cpuMeanMillis} * ${body.sampleCount})
                ) / (${schema.workspaceResourceSummaries.sampleCount} + ${body.sampleCount})
              END`,
          cpuPeakMillis: sql`MAX(COALESCE(${schema.workspaceResourceSummaries.cpuPeakMillis}, 0), ${values.cpuPeakMillis ?? 0})`,
          memoryMeanBytes:
            values.memoryMeanBytes == null
              ? schema.workspaceResourceSummaries.memoryMeanBytes
              : sql`CASE
                WHEN ${schema.workspaceResourceSummaries.memoryMeanBytes} IS NULL THEN ${values.memoryMeanBytes}
                ELSE CAST((
                  (${schema.workspaceResourceSummaries.memoryMeanBytes} * ${schema.workspaceResourceSummaries.sampleCount}) +
                  (${values.memoryMeanBytes} * ${body.sampleCount})
                ) / (${schema.workspaceResourceSummaries.sampleCount} + ${body.sampleCount}) AS INTEGER)
              END`,
          memoryPeakBytes: sql`MAX(COALESCE(${schema.workspaceResourceSummaries.memoryPeakBytes}, 0), ${values.memoryPeakBytes ?? 0})`,
          memoryKernelPeakBytes: sql`MAX(COALESCE(${schema.workspaceResourceSummaries.memoryKernelPeakBytes}, 0), ${values.memoryKernelPeakBytes ?? 0})`,
          memoryWorkingSetMeanBytes:
            values.memoryWorkingSetMeanBytes == null || values.memoryWorkingSetSampleCount === 0
              ? schema.workspaceResourceSummaries.memoryWorkingSetMeanBytes
              : sql`CASE
                WHEN ${schema.workspaceResourceSummaries.memoryWorkingSetMeanBytes} IS NULL
                  OR ${schema.workspaceResourceSummaries.memoryWorkingSetSampleCount} = 0
                THEN ${values.memoryWorkingSetMeanBytes}
                ELSE CAST((
                  (${schema.workspaceResourceSummaries.memoryWorkingSetMeanBytes} * ${schema.workspaceResourceSummaries.memoryWorkingSetSampleCount}) +
                  (${values.memoryWorkingSetMeanBytes} * ${values.memoryWorkingSetSampleCount})
                ) / (${schema.workspaceResourceSummaries.memoryWorkingSetSampleCount} + ${values.memoryWorkingSetSampleCount}) AS INTEGER)
              END`,
          memoryWorkingSetPeakBytes:
            values.memoryWorkingSetPeakBytes == null
              ? schema.workspaceResourceSummaries.memoryWorkingSetPeakBytes
              : sql`CASE
                WHEN ${schema.workspaceResourceSummaries.memoryWorkingSetPeakBytes} IS NULL
                THEN ${values.memoryWorkingSetPeakBytes}
                ELSE MAX(${schema.workspaceResourceSummaries.memoryWorkingSetPeakBytes}, ${values.memoryWorkingSetPeakBytes})
              END`,
          memoryWorkingSetSampleCount: sql`${schema.workspaceResourceSummaries.memoryWorkingSetSampleCount} + ${values.memoryWorkingSetSampleCount}`,
          ioReadBytes:
            values.ioReadBytes == null
              ? schema.workspaceResourceSummaries.ioReadBytes
              : sql`COALESCE(${schema.workspaceResourceSummaries.ioReadBytes}, 0) + ${values.ioReadBytes}`,
          ioWriteBytes:
            values.ioWriteBytes == null
              ? schema.workspaceResourceSummaries.ioWriteBytes
              : sql`COALESCE(${schema.workspaceResourceSummaries.ioWriteBytes}, 0) + ${values.ioWriteBytes}`,
          oomCount: sql`${schema.workspaceResourceSummaries.oomCount} + ${values.oomCount}`,
          toolSpanCount: sql`${schema.workspaceResourceSummaries.toolSpanCount} + ${body.toolSpanCount ?? 0}`,
          completenessJson,
          summaryJson: mergeNetworkSummary(),
          latestChunkId: chunkId,
          updatedAt: now,
        },
      });

    const chunkWrite = db
      .insert(schema.workspaceResourceChunks)
      .values({
        id: chunkId,
        projectId,
        workspaceId,
        summaryId,
        sessionId,
        taskId,
        nodeId,
        chunkSequence: body.chunkSequence,
        sourceVersion: body.sourceVersion,
        r2Key,
        storageFormat: WORKSPACE_RESOURCE_STORAGE_FORMAT,
        compressedBytes,
        uncompressedBytes,
        sha256: actualSha,
        startedAt: body.startedAt,
        endedAt: body.endedAt,
        sampleCount: body.sampleCount,
        gapCount: body.gapCount ?? 0,
        toolSpanCount: body.toolSpanCount ?? 0,
        completenessJson,
        summaryJson,
        rollupJson: buildStoredRollupJson(env, payload, body, {
          projectId,
          workspaceId,
          chunkSequence: body.chunkSequence,
        }),
        createdAt: now,
        expiresAt,
        uploadedByNodeId,
      })
      .onConflictDoNothing({ target: schema.workspaceResourceChunks.id });

    batchAttempted = true;
    const [, inserted] = await db.batch([summaryWrite, chunkWrite]);
    batchCompleted = true;
    if (inserted.meta.changes === 0) {
      const committed = await db
        .select()
        .from(schema.workspaceResourceChunks)
        .where(eq(schema.workspaceResourceChunks.id, chunkId))
        .get();
      if (!committed) throw new Error('Resource history chunk disappeared after conflict');
      if (committed.sha256 !== actualSha) {
        throw errors.conflict(
          'Resource history chunk identity already exists with a different checksum'
        );
      }
      await saveAudit(committed);
      return { summaryId: committed.summaryId ?? summaryId, chunkId, idempotent: true };
    }
    r2ObjectIndexed = true;
    await saveAudit(body);
    return { summaryId, chunkId, idempotent: false };
  } finally {
    // A thrown batch may still be in flight. Retain its attempt object until
    // explicit orphan or workspace-prefix cleanup, rather than risk a late commit.
    if (!r2ObjectIndexed && (!batchAttempted || batchCompleted)) {
      try {
        // A response can fail after D1 committed. Verify ownership before cleanup;
        // if the read fails, retain the object rather than risk deleting history.
        const committed = await db
          .select({ id: schema.workspaceResourceChunks.id })
          .from(schema.workspaceResourceChunks)
          .where(eq(schema.workspaceResourceChunks.r2Key, r2Key))
          .get();
        if (!committed) await env.PROJECT_DATA_ARCHIVE_R2.delete(r2Key);
      } catch (deleteError) {
        log.warn('workspace_resource_history.orphan_cleanup_failed', {
          projectId,
          workspaceId,
          r2Key,
          error: deleteError instanceof Error ? deleteError.message : String(deleteError),
        });
      }
    }
  }
}
