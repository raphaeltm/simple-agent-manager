/**
 * Move files between the control plane and a running workspace through its VM agent.
 *
 * Used by the library MCP tools (upload/download/replace) and by agent model calls, which read
 * binary model inputs from, and write binary model outputs to, the calling agent's workspace.
 * Requests are signed with a short-lived terminal token for the workspace owner.
 */
import { and, eq } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { releaseArrayBuffer } from '../lib/release-array-buffer';
import { parsePositiveInt } from '../lib/route-helpers';
import { signTerminalToken } from './jwt';
import {
  acquireLibraryMemory,
  declaredBodyBytes,
  libraryMemoryHoldBudget,
  type LibraryMemoryHolder,
} from './library-memory';
import { fetchNodeAgent } from './node-agent';
import { getNodeBackendBaseUrl } from './node-agent-readiness';
import { sendWorkspaceMultipart } from './workspace-upload-body';

type AppDb = DrizzleD1Database<typeof schema>;

export interface WorkspaceUploadInput {
  env: Env;
  vmBaseUrl: string;
  nodeId: string;
  workspaceId: string;
  userId: string;
  filename: string;
  data: ArrayBuffer;
  targetPath: string;
}

/** Timeout for VM agent file transfer calls. Override via LIBRARY_MCP_TRANSFER_TIMEOUT_MS. */
const DEFAULT_LIBRARY_MCP_TRANSFER_TIMEOUT_MS = 60_000;
export function getTransferTimeout(env: Env): number {
  return parsePositiveInt(
    env.LIBRARY_MCP_TRANSFER_TIMEOUT_MS,
    DEFAULT_LIBRARY_MCP_TRANSFER_TIMEOUT_MS
  );
}

/** Largest workspace file pulled into a Worker; guards the 128 MB isolate heap. */
const DEFAULT_LIBRARY_UPLOAD_MAX_BYTES = 50 * 1024 * 1024; // 50 MB

/**
 * Validate that a path is relative and does not contain traversal segments.
 * Returns null if valid, or an error message if invalid.
 */
export function validateRelativePath(path: string): string | null {
  if (path.startsWith('/')) {
    return 'Path must be relative (cannot start with /)';
  }
  const segments = path.split('/');
  if (segments.includes('..')) {
    return 'Path cannot contain ".." segments';
  }
  if (segments.includes('.')) {
    return 'Path cannot contain "." segments';
  }
  return null;
}

/**
 * Resolve the workspace's node ID and build the VM agent base URL.
 * Returns null and a JSON-RPC error if the workspace is not found or not running.
 */
export async function resolveWorkspaceVmUrl(
  db: AppDb,
  env: Env,
  workspaceId: string,
  projectId: string
): Promise<{ vmBaseUrl: string; nodeId: string } | { error: string }> {
  const [workspace] = await db
    .select({
      id: schema.workspaces.id,
      status: schema.workspaces.status,
      nodeId: schema.workspaces.nodeId,
    })
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.projectId, projectId)))
    .limit(1);

  if (!workspace) {
    return { error: 'Workspace not found' };
  }
  if (workspace.status !== 'running' && workspace.status !== 'recovery') {
    return { error: `Workspace is not running (status: ${workspace.status})` };
  }
  if (!workspace.nodeId) {
    return { error: 'Workspace has no assigned node' };
  }

  const nodeIdLower = workspace.nodeId.toLowerCase();
  if (!/^[a-z0-9-]+$/.test(nodeIdLower)) {
    return { error: 'Invalid node ID format' };
  }

  const vmBaseUrl = getNodeBackendBaseUrl(workspace.nodeId, env);
  return { vmBaseUrl, nodeId: workspace.nodeId };
}

/**
 * Upload a file to the workspace via VM agent multipart upload.
 */
export async function uploadToWorkspace(input: WorkspaceUploadInput): Promise<void> {
  const { env, vmBaseUrl, nodeId, workspaceId, userId, filename, data, targetPath } = input;
  const { token } = await signTerminalToken(userId, workspaceId, env);
  const url = `${vmBaseUrl}/workspaces/${encodeURIComponent(workspaceId)}/files/upload`;

  await sendWorkspaceMultipart(
    data,
    filename,
    targetPath,
    getTransferTimeout(env),
    (body, contentType, signal) =>
      fetchNodeAgent(
        nodeId,
        env,
        url,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
          body,
          signal,
        },
        getTransferTimeout(env)
      )
  );
}

/** Open a workspace file download and validate its status and declared size. */
async function openWorkspaceDownload(
  env: Env,
  vmBaseUrl: string,
  nodeId: string,
  workspaceId: string,
  userId: string,
  filePath: string,
  maxBytes: number
): Promise<{ res: Response; declaredBytes: number | undefined }> {
  const { token } = await signTerminalToken(userId, workspaceId, env);
  const params = new URLSearchParams({ path: filePath });
  const url = `${vmBaseUrl}/workspaces/${encodeURIComponent(workspaceId)}/files/download?${params.toString()}`;

  // Use Authorization header for server-to-server calls (not query param)
  const res = await fetchNodeAgent(
    nodeId,
    env,
    url,
    {
      // Ask for the bytes as stored, so Content-Length describes what the reader receives.
      headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' },
    },
    getTransferTimeout(env)
  );

  if (!res.ok) {
    const text = await res.text().catch(() => 'unknown');
    if (res.status === 404) {
      throw new Error(`File not found in workspace: ${filePath}`);
    }
    throw new Error(`VM agent download failed: ${res.status} ${text}`);
  }

  // Guard against oversized responses to avoid OOM in Workers (128 MB heap)
  const declaredBytes = declaredBodyBytes(res.headers);
  if (declaredBytes !== undefined && declaredBytes > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`File too large: ${declaredBytes} bytes exceeds maximum ${maxBytes}`);
  }
  return { res, declaredBytes };
}

/** Read the body, never returning more than `maxBytes`. */
async function readWorkspaceDownload(
  res: Response,
  maxBytes: number
): Promise<{ data: ArrayBuffer; contentType: string }> {
  // Content-Length may be absent or understated; stop reading as soon as the body passes
  // `maxBytes`, so memory never exceeds what the caller reserved.
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        await reader.cancel('workspace file exceeds its byte limit').catch(() => undefined);
        throw new Error(`File too large: ${total} bytes exceeds maximum ${maxBytes}`);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const contentType = res.headers.get('Content-Type') || 'application/octet-stream';
  return { data: bytes.buffer, contentType };
}

/**
 * Download a file from the workspace via VM agent.
 * Returns the file data as ArrayBuffer and the content type.
 */
export async function downloadFromWorkspace(
  env: Env,
  vmBaseUrl: string,
  nodeId: string,
  workspaceId: string,
  userId: string,
  filePath: string,
  maxBytesOverride?: number
): Promise<{ data: ArrayBuffer; contentType: string }> {
  const maxBytes =
    maxBytesOverride ??
    parsePositiveInt(env.LIBRARY_UPLOAD_MAX_BYTES, DEFAULT_LIBRARY_UPLOAD_MAX_BYTES);
  const { res } = await openWorkspaceDownload(
    env,
    vmBaseUrl,
    nodeId,
    workspaceId,
    userId,
    filePath,
    maxBytes
  );
  return readWorkspaceDownload(res, maxBytes);
}

/**
 * Download a workspace file into Library memory sized by the VM agent's declared length, run
 * `operation` on it, then release both the buffer and the reservation.
 *
 * The reservation is taken once response headers arrive and before the body is buffered, so a
 * small file reserves its own size instead of the whole budget; a response without a valid
 * Content-Length still reserves the whole budget. The body may never exceed what was reserved.
 */
export async function withWorkspaceFileDownload<T>(
  input: {
    env: Env;
    vmBaseUrl: string;
    nodeId: string;
    workspaceId: string;
    userId: string;
    filePath: string;
    holder: LibraryMemoryHolder;
  },
  operation: (file: { data: ArrayBuffer; contentType: string }) => Promise<T>
): Promise<T> {
  const { env } = input;
  const uploadMax = parsePositiveInt(
    env.LIBRARY_UPLOAD_MAX_BYTES,
    DEFAULT_LIBRARY_UPLOAD_MAX_BYTES
  );
  const transferTimeoutMs = getTransferTimeout(env);
  const { res, declaredBytes } = await openWorkspaceDownload(
    env,
    input.vmBaseUrl,
    input.nodeId,
    input.workspaceId,
    input.userId,
    input.filePath,
    uploadMax
  );
  let release: () => void;
  try {
    // Phases: the body read and the storage write that follows, each bounded by the transfer
    // timeout (`fetchNodeAgent`, R2/VM transfer).
    release = acquireLibraryMemory(declaredBytes, {
      holder: input.holder,
      maxHoldMs: libraryMemoryHoldBudget(transferTimeoutMs, transferTimeoutMs),
    });
  } catch (error) {
    // Headers only so far; nothing buffered.
    void res.body?.cancel().catch(() => {});
    throw error;
  }
  try {
    const file = await readWorkspaceDownload(res, declaredBytes ?? uploadMax);
    try {
      return await operation(file);
    } finally {
      releaseArrayBuffer(file.data);
    }
  } finally {
    release();
  }
}
