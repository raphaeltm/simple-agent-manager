import type { Env } from '../env';
import { parsePositiveInt } from '../lib/route-helpers';
import { parseJsonRecord } from '../lib/runtime-validation';
import { AppError, errors } from '../middleware/error';
import { hasNetworkBytes, type NetworkBytes } from './workspace-resource-network';

export const WORKSPACE_RESOURCE_STORAGE_FORMAT = 'resource-history-gzip-json-v1';
const DEFAULT_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_UNCOMPRESSED_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_METADATA_MAX_BYTES = 8 * 1024;
const DEFAULT_TOOL_NAME_MAX_BYTES = 256;

const RESOURCE_TOOL_KINDS = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
  // Pre-label VM agents emitted this correlation-only sentinel.
  'acp_tool_call',
]);

export interface WorkspaceResourceUploadBody {
  workspaceId: string;
  nodeId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  agentProfileId?: string | null;
  skillId?: string | null;
  agentType?: string | null;
  runtime?: string | null;
  sourceVersion: number;
  chunkSequence: number;
  startedAt: number;
  endedAt: number;
  sampleCount: number;
  gapCount?: number;
  toolSpanCount?: number;
  compressedBase64: string;
  compressedBytes: number;
  uncompressedBytes: number;
  sha256: string;
  storageFormat?: string;
  completeness: Record<string, unknown>;
  summary: WorkspaceResourceSummaryPayload;
}

export interface WorkspaceResourceSummaryPayload {
  cpuMeanMillis?: number | null;
  cpuPeakMillis?: number | null;
  memoryMeanBytes?: number | null;
  memoryPeakBytes?: number | null;
  memoryKernelPeakBytes?: number | null;
  memoryWorkingSetMeanBytes?: number | null;
  memoryWorkingSetPeakBytes?: number | null;
  memoryWorkingSetSampleCount?: number | null;
  ioReadBytes?: number | null;
  ioWriteBytes?: number | null;
  oomCount?: number | null;
  [key: string]: unknown;
}

export interface WorkspaceResourceChunkPayload {
  samples?: ResourceSamplePoint[];
  toolSpans?: ResourceToolSpan[];
  gaps?: Array<Record<string, unknown>>;
  notes?: string[];
  [key: string]: unknown;
}

export interface ResourceSamplePoint extends Partial<NetworkBytes> {
  t: number;
  cpuMillis?: number;
  memoryBytes?: number;
  memoryPeakBytes?: number;
  memoryWorkingSetBytes?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  oom?: number;
  gap?: boolean;
  [key: string]: unknown;
}

export interface ResourceToolSpan {
  id?: string;
  toolCallId?: string;
  kind?: string;
  toolName?: string;
  startedAt: number;
  endedAt?: number;
  concurrency?: number;
  sampleCount?: number;
  approximate?: boolean;
  [key: string]: unknown;
}

export function getWorkspaceResourceUploadMaxBytes(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_UPLOAD_MAX_BYTES, DEFAULT_UPLOAD_MAX_BYTES);
}

export function uncompressedMaxBytes(env: Env): number {
  return parsePositiveInt(
    env.WORKSPACE_RESOURCE_UNCOMPRESSED_MAX_BYTES,
    DEFAULT_UNCOMPRESSED_MAX_BYTES
  );
}

export function metadataMaxBytes(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_METADATA_MAX_BYTES, DEFAULT_METADATA_MAX_BYTES);
}

export function toolNameMaxBytes(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_RESOURCE_TOOL_NAME_MAX_BYTES, DEFAULT_TOOL_NAME_MAX_BYTES);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function boundedJsonStringify(value: unknown, field: string, maxBytes: number): string {
  const json = JSON.stringify(value ?? {});
  if (utf8ByteLength(json) > maxBytes) {
    throw errors.badRequest(`${field} exceeds configured metadata byte limit`);
  }
  return json;
}

export function assertFiniteInteger(value: number, field: string, min = 0): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw errors.badRequest(`${field} must be a safe integer >= ${min}`);
  }
}

export function assertFiniteMetric(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw errors.badRequest(`${field} must be a finite non-negative number`);
  }
  return value;
}

function decodeBase64(value: string): Uint8Array {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.codePointAt(i) ?? 0;
    return bytes;
  } catch {
    throw errors.badRequest('compressedBase64 must be valid base64');
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

async function gzipJson(value: unknown): Promise<{ bytes: Uint8Array; uncompressedBytes: number }> {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const stream = new Blob([encoded]).stream().pipeThrough(new CompressionStream('gzip'));
  return {
    bytes: new Uint8Array(await new Response(stream).arrayBuffer()),
    uncompressedBytes: encoded.byteLength,
  };
}

export async function readBoundedGzipJson(
  bytes: Uint8Array,
  maxBytes: number,
  maxToolNameBytes: number
): Promise<{ value: WorkspaceResourceChunkPayload; byteLength: number }> {
  let total = 0;
  const chunks: Uint8Array[] = [];
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
    .getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw errors.badRequest('Resource history chunk exceeds configured uncompressed limit');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw errors.badRequest('Resource history chunk must contain gzip-compressed JSON');
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const record = parseJsonRecord(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(merged),
      'workspace_resource_history.chunk'
    );
    return {
      value: normalizeChunkPayload(record, maxToolNameBytes),
      byteLength: total,
    };
  } catch {
    throw errors.badRequest('Resource history chunk must contain gzip-compressed JSON');
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isResourceSamplePoint(value: unknown): value is ResourceSamplePoint {
  if (!isJsonObject(value)) return false;
  return typeof value.t === 'number' && Number.isFinite(value.t);
}

function truncateUtf8(value: string, maxBytes: number): string {
  let output = '';
  let bytes = 0;
  for (const character of value) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    output += character;
    bytes += characterBytes;
  }
  return output;
}

function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
  });
}

function normalizeToolName(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = truncateUtf8(value.trim(), maxBytes);
  return name && !containsControlCharacter(name) ? name : undefined;
}

function normalizeResourceToolSpan(
  value: unknown,
  maxToolNameBytes: number
): ResourceToolSpan | null {
  if (!isJsonObject(value)) return null;
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) return null;

  const span: ResourceToolSpan = { startedAt: value.startedAt };
  if (typeof value.id === 'string') span.id = value.id;
  if (typeof value.toolCallId === 'string') span.toolCallId = value.toolCallId;
  if (typeof value.kind === 'string' && RESOURCE_TOOL_KINDS.has(value.kind)) {
    span.kind = value.kind;
  }
  const normalizedName = normalizeToolName(value.toolName, maxToolNameBytes);
  if (normalizedName) span.toolName = normalizedName;
  if (typeof value.endedAt === 'number' && Number.isFinite(value.endedAt)) {
    span.endedAt = value.endedAt;
  }
  if (typeof value.concurrency === 'number' && Number.isFinite(value.concurrency)) {
    span.concurrency = value.concurrency;
  }
  if (typeof value.sampleCount === 'number' && Number.isFinite(value.sampleCount)) {
    span.sampleCount = value.sampleCount;
  }
  if (typeof value.approximate === 'boolean') span.approximate = value.approximate;
  return span;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function normalizeChunkPayload(
  record: Record<string, unknown>,
  maxToolNameBytes: number
): WorkspaceResourceChunkPayload {
  const payload: WorkspaceResourceChunkPayload = { ...record };
  payload.samples = Array.isArray(record.samples)
    ? record.samples.filter(isResourceSamplePoint)
    : undefined;
  for (const sample of payload.samples ?? []) {
    if (sample.gap || sample.unsupported || !hasNetworkBytes(sample)) {
      delete sample.networkReceivedBytes;
      delete sample.networkSentBytes;
    }
    delete sample.networkAudit;
  }
  payload.toolSpans = Array.isArray(record.toolSpans)
    ? record.toolSpans
        .map((span) => normalizeResourceToolSpan(span, maxToolNameBytes))
        .filter((span): span is ResourceToolSpan => span !== null)
    : undefined;
  payload.gaps = Array.isArray(record.gaps) ? record.gaps.filter(isJsonObject) : undefined;
  payload.notes = stringArray(record.notes);
  return payload;
}

export function assertWorkspaceResourceUploadMetadata(body: WorkspaceResourceUploadBody): void {
  assertFiniteInteger(body.sourceVersion, 'sourceVersion', 1);
  assertFiniteInteger(body.chunkSequence, 'chunkSequence', 0);
  assertFiniteInteger(body.startedAt, 'startedAt', 1);
  assertFiniteInteger(body.endedAt, 'endedAt', body.startedAt);
  assertFiniteInteger(body.sampleCount, 'sampleCount', 0);
  assertFiniteInteger(body.gapCount ?? 0, 'gapCount', 0);
  assertFiniteInteger(body.toolSpanCount ?? 0, 'toolSpanCount', 0);
  assertFiniteInteger(body.compressedBytes, 'compressedBytes', 1);
  assertFiniteInteger(body.uncompressedBytes, 'uncompressedBytes', 1);
  if (
    (body.storageFormat ?? WORKSPACE_RESOURCE_STORAGE_FORMAT) !== WORKSPACE_RESOURCE_STORAGE_FORMAT
  ) {
    throw errors.badRequest(`storageFormat must be ${WORKSPACE_RESOURCE_STORAGE_FORMAT}`);
  }
}

export async function validateWorkspaceResourceChunkBytes(
  env: Env,
  body: WorkspaceResourceUploadBody
): Promise<{
  bytes: Uint8Array;
  actualSha: string;
  compressedBytes: number;
  uncompressedBytes: number;
  payload: WorkspaceResourceChunkPayload;
  networkAudit: unknown;
}> {
  const bytes = decodeBase64(body.compressedBase64);
  if (bytes.byteLength !== body.compressedBytes) {
    throw errors.badRequest('compressedBytes does not match decoded payload size');
  }
  if (bytes.byteLength > getWorkspaceResourceUploadMaxBytes(env)) {
    throw errors.badRequest('Resource history chunk exceeds configured upload limit');
  }

  const uploadedSha = await sha256Hex(bytes);
  if (uploadedSha !== body.sha256.toLowerCase()) {
    throw errors.badRequest('Resource history chunk checksum mismatch');
  }
  if (body.uncompressedBytes > uncompressedMaxBytes(env)) {
    throw errors.badRequest('Resource history chunk exceeds configured uncompressed limit');
  }

  const decodedChunk = await readBoundedGzipJson(
    bytes,
    uncompressedMaxBytes(env),
    toolNameMaxBytes(env)
  );
  if (decodedChunk.byteLength !== body.uncompressedBytes) {
    throw errors.badRequest('uncompressedBytes does not match decoded payload size');
  }

  // Archive the allowlisted representation. This prevents an authenticated but
  // buggy agent from retaining tool titles, inputs, or uncapped metadata in R2.
  // Destination observations have a shorter lifetime and separate authorization.
  const { networkAudit, ...payload } = decodedChunk.value;
  const sanitized = await gzipJson(payload);
  if (sanitized.uncompressedBytes > uncompressedMaxBytes(env)) {
    throw errors.badRequest(
      'Normalized resource history chunk exceeds configured uncompressed limit'
    );
  }
  if (sanitized.bytes.byteLength > getWorkspaceResourceUploadMaxBytes(env)) {
    throw errors.badRequest('Normalized resource history chunk exceeds configured upload limit');
  }
  return {
    bytes: sanitized.bytes,
    actualSha: await sha256Hex(sanitized.bytes),
    compressedBytes: sanitized.bytes.byteLength,
    uncompressedBytes: sanitized.uncompressedBytes,
    payload,
    networkAudit,
  };
}
