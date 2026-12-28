import { eq, inArray, lte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';

export const R2_PREFIX = 'resource-history/v1';
const DEFAULT_RAW_RETENTION_DAYS = 90;
const DEFAULT_SUMMARY_RETENTION_DAYS = 180;
const DEFAULT_CLEANUP_BATCH_SIZE = 50;
const DEFAULT_OBJECT_CLEANUP_LIMIT = 5000;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface WorkspaceResourceCleanupStats {
  expiredChunksSelected: number;
  expiredChunksDeleted: number;
  expiredChunkDeleteErrors: number;
  summariesSelected: number;
  summariesDeleted: number;
}

export function retentionDays(env: Env, key: 'raw' | 'summary'): number {
  return key === 'raw'
    ? parsePositiveInt(env.WORKSPACE_RESOURCE_RAW_RETENTION_DAYS, DEFAULT_RAW_RETENTION_DAYS)
    : parsePositiveInt(
        env.WORKSPACE_RESOURCE_SUMMARY_RETENTION_DAYS,
        DEFAULT_SUMMARY_RETENTION_DAYS
      );
}

function cleanupBatchSize(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_CLEANUP_BATCH_SIZE, DEFAULT_CLEANUP_BATCH_SIZE);
}

function objectCleanupLimit(env: Env): number {
  return parsePositiveInt(
    env.WORKSPACE_RESOURCE_OBJECT_CLEANUP_LIMIT,
    DEFAULT_OBJECT_CLEANUP_LIMIT
  );
}

export interface WorkspaceResourceObjectCleanupStats {
  prefix: string;
  listedObjects: number;
  deletedObjects: number;
  truncated: boolean;
}

async function deleteWorkspaceResourceHistoryObjectsByPrefix(
  env: Env,
  prefix: string,
  limit: number
): Promise<WorkspaceResourceObjectCleanupStats> {
  let listedObjects = 0;
  let deletedObjects = 0;
  let truncated = false;

  while (listedObjects < limit) {
    const pageLimit = Math.min(1000, limit - listedObjects);
    const page = await env.PROJECT_DATA_ARCHIVE_R2.list({ prefix, limit: pageLimit });
    if (page.objects.length === 0) {
      truncated = Boolean(page.truncated);
      break;
    }
    for (const object of page.objects) {
      listedObjects += 1;
      await env.PROJECT_DATA_ARCHIVE_R2.delete(object.key);
      deletedObjects += 1;
      if (listedObjects >= limit) break;
    }
    if (listedObjects >= limit) {
      truncated = Boolean(page.truncated);
      break;
    }
  }

  return { prefix, listedObjects, deletedObjects, truncated };
}

export async function deleteWorkspaceResourceHistoryObjectsForProject(
  env: Env,
  projectId: string
): Promise<WorkspaceResourceObjectCleanupStats> {
  return deleteWorkspaceResourceHistoryObjectsByPrefix(
    env,
    `${R2_PREFIX}/projects/${projectId}/`,
    objectCleanupLimit(env)
  );
}

export async function deleteWorkspaceResourceHistoryObjectsForWorkspace(
  env: Env,
  projectId: string,
  workspaceId: string
): Promise<WorkspaceResourceObjectCleanupStats> {
  return deleteWorkspaceResourceHistoryObjectsByPrefix(
    env,
    `${R2_PREFIX}/projects/${projectId}/workspaces/${workspaceId}/`,
    objectCleanupLimit(env)
  );
}

export async function runWorkspaceResourceHistoryCleanup(
  env: Env,
  now = Date.now()
): Promise<WorkspaceResourceCleanupStats> {
  const db = drizzle(env.DATABASE, { schema });
  const limit = cleanupBatchSize(env);
  const stats: WorkspaceResourceCleanupStats = {
    expiredChunksSelected: 0,
    expiredChunksDeleted: 0,
    expiredChunkDeleteErrors: 0,
    summariesSelected: 0,
    summariesDeleted: 0,
  };

  const expiredChunks = await db
    .select({
      id: schema.workspaceResourceChunks.id,
      r2Key: schema.workspaceResourceChunks.r2Key,
    })
    .from(schema.workspaceResourceChunks)
    .where(lte(schema.workspaceResourceChunks.expiresAt, now))
    .orderBy(schema.workspaceResourceChunks.expiresAt)
    .limit(limit);
  stats.expiredChunksSelected = expiredChunks.length;

  for (const chunk of expiredChunks) {
    try {
      await env.PROJECT_DATA_ARCHIVE_R2.delete(chunk.r2Key);
      await db
        .delete(schema.workspaceResourceChunks)
        .where(eq(schema.workspaceResourceChunks.id, chunk.id));
      stats.expiredChunksDeleted += 1;
    } catch (error) {
      stats.expiredChunkDeleteErrors += 1;
      log.warn('workspace_resource_history.cleanup_chunk_failed', {
        chunkId: chunk.id,
        r2Key: chunk.r2Key,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const summaryCutoff = now - retentionDays(env, 'summary') * MS_PER_DAY;
  const oldSummaries = await db
    .select({ id: schema.workspaceResourceSummaries.id })
    .from(schema.workspaceResourceSummaries)
    .where(lte(schema.workspaceResourceSummaries.updatedAt, summaryCutoff))
    .orderBy(schema.workspaceResourceSummaries.updatedAt)
    .limit(limit);
  stats.summariesSelected = oldSummaries.length;

  const summaryIds = oldSummaries.map((row) => row.id);
  if (summaryIds.length > 0) {
    const deleted = await db
      .delete(schema.workspaceResourceSummaries)
      .where(inArray(schema.workspaceResourceSummaries.id, summaryIds))
      .returning({ id: schema.workspaceResourceSummaries.id });
    stats.summariesDeleted = deleted.length;
  }

  return stats;
}
