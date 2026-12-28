import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { parsePositiveInt } from '../lib/route-helpers';
import { errors } from '../middleware/error';
import {
  readBoundedGzipJson,
  type ResourceSamplePoint,
  type ResourceToolSpan,
  sha256Hex,
  toolNameMaxBytes,
  uncompressedMaxBytes,
} from './workspace-resource-codec';
import { type NetworkSummary, readNetworkSummary } from './workspace-resource-network';

const DEFAULT_DETAIL_MAX_POINTS = 720;
const DEFAULT_LIST_LIMIT = 24;

export interface WorkspaceResourceHistoryResponse {
  networkCoverage: string;
  summary: PublicWorkspaceResourceSummary | null;
  chunks: PublicWorkspaceResourceChunk[];
  detail?: {
    chunkId: string;
    samples: ResourceSamplePoint[];
    toolSpans: ResourceToolSpan[];
    gaps: Array<Record<string, unknown>>;
    originalSampleCount: number;
    downsampled: boolean;
    downsampleLimit: number;
  };
}

export interface PublicWorkspaceResourceSummary extends Partial<NetworkSummary> {
  id: string;
  projectId: string;
  workspaceId: string;
  sessionId: string | null;
  taskId: string | null;
  nodeId: string | null;
  agentProfileId: string | null;
  skillId: string | null;
  agentType: string | null;
  runtime: string;
  sourceVersion: number;
  startedAt: number;
  endedAt: number;
  sampleCount: number;
  gapCount: number;
  toolSpanCount: number;
  cpuMeanMillis: number | null;
  cpuPeakMillis: number | null;
  memoryMeanBytes: number | null;
  memoryPeakBytes: number | null;
  memoryKernelPeakBytes: number | null;
  memoryWorkingSetMeanBytes: number | null;
  memoryWorkingSetPeakBytes: number | null;
  ioReadBytes: number | null;
  ioWriteBytes: number | null;
  oomCount: number;
  completeness: unknown;
  summary: unknown;
  firstChunkId: string | null;
  latestChunkId: string | null;
}

export interface PublicWorkspaceResourceChunk {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  taskId: string | null;
  nodeId: string | null;
  chunkSequence: number;
  sourceVersion: number;
  storageFormat: string;
  compressedBytes: number;
  uncompressedBytes: number;
  sha256: string;
  startedAt: number;
  endedAt: number;
  sampleCount: number;
  gapCount: number;
  toolSpanCount: number;
  completeness: unknown;
  summary: unknown;
  expiresAt: number;
}

function readLimit(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_LIST_LIMIT, DEFAULT_LIST_LIMIT);
}

function detailMaxPoints(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_DETAIL_MAX_POINTS, DEFAULT_DETAIL_MAX_POINTS);
}

function jsonParseOrNull(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function publicSummary(row: schema.WorkspaceResourceSummaryRow): PublicWorkspaceResourceSummary {
  const summary = jsonParseOrNull(row.summaryJson);
  return {
    id: row.id,
    projectId: row.projectId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    taskId: row.taskId,
    nodeId: row.nodeId,
    agentProfileId: row.agentProfileId,
    skillId: row.skillId,
    agentType: row.agentType,
    runtime: row.runtime,
    sourceVersion: row.sourceVersion,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    sampleCount: row.sampleCount,
    gapCount: row.gapCount,
    toolSpanCount: row.toolSpanCount,
    cpuMeanMillis: row.cpuMeanMillis,
    cpuPeakMillis: row.cpuPeakMillis,
    memoryMeanBytes: row.memoryMeanBytes,
    memoryPeakBytes: row.memoryPeakBytes,
    memoryKernelPeakBytes: row.memoryKernelPeakBytes,
    memoryWorkingSetMeanBytes: row.memoryWorkingSetMeanBytes,
    memoryWorkingSetPeakBytes: row.memoryWorkingSetPeakBytes,
    ioReadBytes: row.ioReadBytes,
    ioWriteBytes: row.ioWriteBytes,
    oomCount: row.oomCount,
    completeness: jsonParseOrNull(row.completenessJson),
    ...readNetworkSummary(summary),
    summary,
    firstChunkId: row.firstChunkId,
    latestChunkId: row.latestChunkId,
  };
}

function publicChunk(row: schema.WorkspaceResourceChunkRow): PublicWorkspaceResourceChunk {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    taskId: row.taskId,
    nodeId: row.nodeId,
    chunkSequence: row.chunkSequence,
    sourceVersion: row.sourceVersion,
    storageFormat: row.storageFormat,
    compressedBytes: row.compressedBytes,
    uncompressedBytes: row.uncompressedBytes,
    sha256: row.sha256,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    sampleCount: row.sampleCount,
    gapCount: row.gapCount,
    toolSpanCount: row.toolSpanCount,
    completeness: jsonParseOrNull(row.completenessJson),
    summary: jsonParseOrNull(row.summaryJson),
    expiresAt: row.expiresAt,
  };
}

function sampleScore(sample: ResourceSamplePoint): number {
  return Math.max(
    Number(sample.cpuMillis ?? 0),
    Number(sample.memoryBytes ?? 0) / (1024 * 1024),
    Number(sample.memoryPeakBytes ?? 0) / (1024 * 1024),
    Number(sample.memoryWorkingSetBytes ?? 0) / (1024 * 1024),
    sample.gap ? Number.MAX_SAFE_INTEGER : 0
  );
}

export function downsamplePreservingSpikes(
  samples: ResourceSamplePoint[],
  maxPoints: number
): { samples: ResourceSamplePoint[]; downsampled: boolean } {
  if (samples.length <= maxPoints) return { samples, downsampled: false };
  if (maxPoints < 3) return { samples: samples.slice(0, maxPoints), downsampled: true };
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) return { samples: [], downsampled: false };
  const buckets = maxPoints - 2;
  const middle = samples.slice(1, -1);
  const bucketSize = Math.ceil(middle.length / buckets);
  const selected: ResourceSamplePoint[] = [first];
  for (let i = 0; i < middle.length; i += bucketSize) {
    const bucket = middle.slice(i, i + bucketSize);
    const bucketFirst = bucket[0];
    if (!bucketFirst) continue;
    selected.push(
      bucket.reduce(
        (best, sample) => (sampleScore(sample) > sampleScore(best) ? sample : best),
        bucketFirst
      )
    );
  }
  selected.push(last);
  return { samples: selected, downsampled: true };
}

export async function readChunkPayload(env: Env, chunk: schema.WorkspaceResourceChunkRow) {
  const object = await env.PROJECT_DATA_ARCHIVE_R2.get(chunk.r2Key);
  if (!object) throw errors.notFound('Resource history chunk');
  const compressedBytes = new Uint8Array(await object.arrayBuffer());
  if (compressedBytes.byteLength !== chunk.compressedBytes) {
    throw errors.internal('Resource history chunk failed size verification');
  }
  const actualSha = await sha256Hex(compressedBytes);
  if (actualSha !== chunk.sha256) {
    log.warn('workspace_resource_history.chunk_checksum_mismatch', {
      chunkId: chunk.id,
      projectId: chunk.projectId,
      workspaceId: chunk.workspaceId,
    });
    throw errors.internal('Resource history chunk failed integrity verification');
  }
  if (chunk.uncompressedBytes > uncompressedMaxBytes(env)) {
    throw errors.internal('Resource history chunk exceeds configured uncompressed limit');
  }
  const decoded = await readBoundedGzipJson(
    compressedBytes,
    uncompressedMaxBytes(env),
    toolNameMaxBytes(env)
  );
  if (decoded.byteLength !== chunk.uncompressedBytes) {
    throw errors.internal('Resource history chunk failed decoded size verification');
  }
  const parsed = decoded.value;
  const samples = Array.isArray(parsed.samples) ? parsed.samples : [];
  const toolSpans = Array.isArray(parsed.toolSpans) ? parsed.toolSpans : [];
  const gaps = Array.isArray(parsed.gaps) ? parsed.gaps : [];
  const maxPoints = detailMaxPoints(env);
  const downsampled = downsamplePreservingSpikes(samples, maxPoints);
  return {
    chunkId: chunk.id,
    samples: downsampled.samples,
    toolSpans,
    gaps,
    originalSampleCount: samples.length,
    downsampled: downsampled.downsampled,
    downsampleLimit: maxPoints,
  };
}

export async function getWorkspaceResourceHistory(
  env: Env,
  input: {
    projectId: string;
    sessionId?: string | null;
    taskId?: string | null;
    workspaceId?: string | null;
    detailChunkId?: string | null;
  }
): Promise<WorkspaceResourceHistoryResponse> {
  const db = drizzle(env.DATABASE, { schema });
  const limit = readLimit(env);
  const filters = [eq(schema.workspaceResourceChunks.projectId, input.projectId)];
  if (input.sessionId) filters.push(eq(schema.workspaceResourceChunks.sessionId, input.sessionId));
  if (input.taskId) filters.push(eq(schema.workspaceResourceChunks.taskId, input.taskId));
  if (input.workspaceId)
    filters.push(eq(schema.workspaceResourceChunks.workspaceId, input.workspaceId));

  const chunks = await db
    .select()
    .from(schema.workspaceResourceChunks)
    .where(and(...filters))
    .orderBy(desc(schema.workspaceResourceChunks.startedAt))
    .limit(limit);

  const summaryFilters = [eq(schema.workspaceResourceSummaries.projectId, input.projectId)];
  if (input.sessionId)
    summaryFilters.push(eq(schema.workspaceResourceSummaries.sessionId, input.sessionId));
  if (input.taskId) summaryFilters.push(eq(schema.workspaceResourceSummaries.taskId, input.taskId));
  if (input.workspaceId)
    summaryFilters.push(eq(schema.workspaceResourceSummaries.workspaceId, input.workspaceId));
  const summary = await db
    .select()
    .from(schema.workspaceResourceSummaries)
    .where(and(...summaryFilters))
    .orderBy(desc(schema.workspaceResourceSummaries.endedAt))
    .get();

  const selectedChunk = input.detailChunkId
    ? (chunks.find((chunk) => chunk.id === input.detailChunkId) ??
      (await db
        .select()
        .from(schema.workspaceResourceChunks)
        .where(and(...filters, eq(schema.workspaceResourceChunks.id, input.detailChunkId)))
        .get()))
    : null;

  return {
    networkCoverage:
      'Network bytes cover measured Linux workspace interface intervals only, including tools and background traffic. The summary describes its workspace. Compare networkSampleCount with sampleCount. Missing means unmeasured. Use summaries for totals, as detail may be downsampled.',
    summary: summary ? publicSummary(summary) : null,
    chunks: chunks.map(publicChunk),
    ...(selectedChunk ? { detail: await readChunkPayload(env, selectedChunk) } : {}),
  };
}
