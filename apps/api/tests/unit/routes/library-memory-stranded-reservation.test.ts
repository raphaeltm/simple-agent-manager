/**
 * Production 2026-12-09: for ~45 minutes every MCP `upload_to_library` and `replace_library_file`
 * in one isolate got 429 "Another Library transfer is in progress", while small browser previews
 * kept succeeding. A small reservation had been stranded: its release only runs inside the request
 * that took it, and that request never finished. The MCP writers reserved the whole budget, so
 * any stranded byte refused them, and nothing ever expired the stranded bytes.
 *
 * These tests enter through the real MCP handlers and the real workspace download; only the VM
 * agent fetch, storage and D1 are replaced. A "stranded" reservation is one whose load or write
 * never settles, which is what a canceled Workers request leaves behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  getFile: vi.fn(),
  workspaceRead: vi.fn(),
  workspaceWrite: vi.fn(),
  upload: vi.fn(),
  replace: vi.fn(),
  diagnostic: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}));
vi.mock('../../../src/lib/logger', async (original) => {
  const actual = await original<typeof import('../../../src/lib/logger')>();
  return { ...actual, log: { ...actual.log, warn: mocks.logWarn, error: mocks.logError } };
});
vi.mock('drizzle-orm/d1', () => ({ drizzle: () => ({}) }));
vi.mock('../../../src/services/file-library', () => ({
  downloadFile: mocks.download,
  uploadFile: mocks.upload,
  replaceFile: mocks.replace,
  getFile: mocks.getFile,
  getMaxTagsPerFile: () => 20,
  getDownloadTimeoutMs: () => 60_000,
  getListMaxPageSize: () => 200,
  listFiles: vi.fn(),
  validateDirectory: vi.fn(),
  updateTags: vi.fn(),
}));
vi.mock('../../../src/services/node-agent', () => ({ fetchNodeAgent: mocks.workspaceRead }));
vi.mock('../../../src/services/jwt', () => ({
  signWorkspaceConnectionToken: async () => ({ token: 'workspace-connection-token' }),
}));
vi.mock('../../../src/services/workspace-file-transfer', async (original) => ({
  ...(await original<typeof import('../../../src/services/workspace-file-transfer')>()),
  resolveWorkspaceVmUrl: async () => ({ vmBaseUrl: 'https://vm.example.test', nodeId: 'node' }),
  uploadToWorkspace: mocks.workspaceWrite,
  validateRelativePath: () => null,
}));
vi.mock('../../../src/routes/mcp/_helpers', async (original) => ({
  ...(await original<typeof import('../../../src/routes/mcp/_helpers')>()),
  resolveSessionId: async () => 'session',
}));
vi.mock('../../../src/services/fleet-ops/debug-package-access', () => ({
  mcpDebugPackageFileAccess: async () => null,
  mcpDebugPackageGrant: async () => null,
  debugPackageListOptions: () => ({}),
}));
vi.mock('../../../src/services/node-diagnostics-access', () => ({
  runNodeDiagnostic: mocks.diagnostic,
}));

import type { Env } from '../../../src/env';
import {
  handleDownloadLibraryFile,
  handleReplaceLibraryFile,
  handleUploadToLibrary,
} from '../../../src/routes/mcp/library-tools';
import { captureDebugPackage } from '../../../src/services/fleet-ops/debug-packages';
import type { FleetOpsSettings } from '../../../src/services/fleet-ops/settings';
import {
  acquireLibraryMemory,
  DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS,
  LIBRARY_MEMORY_BUDGET_BYTES,
} from '../../../src/services/library-memory';
import type { NodeAccess } from '../../../src/services/node-diagnostics-access';

const env = { DATABASE: {}, R2: {}, ENCRYPTION_KEY: 'test-only' } as unknown as Env;
const token = {
  userId: 'user',
  projectId: 'project',
  taskId: 'task',
  workspaceId: 'workspace',
  createdAt: '',
};
/**
 * `libraryMemoryHoldBudget(transfer, transfer)` with the default 60 s transfer timeout: twice
 * the phases is 4 minutes, raised to the 10-minute floor.
 */
const MCP_WRITE_HOLD_MS = DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS;
const never = () => new Promise<never>(() => {});

/** A VM agent file download response; `declared` overrides the Content-Length header. */
function workspaceFile(
  bytes: number,
  init: { declared?: number | null; cancel?: () => void } = {}
): Response {
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
      cancel: init.cancel,
    },
    { highWaterMark: 0 }
  );
  const headers: Record<string, string> = { 'Content-Type': 'text/markdown' };
  const declared = init.declared === undefined ? bytes : init.declared;
  if (declared !== null) headers['Content-Length'] = String(declared);
  return new Response(body, { headers });
}

/** Let the handler reach its pending storage/load call. */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function uploadFailure(): string {
  const call = mocks.logError.mock.calls.find(([name]) => name === 'mcp.upload_to_library.error');
  return String((call?.[1] as { error?: unknown } | undefined)?.error);
}

function eventLogged(event: string) {
  return mocks.logWarn.mock.calls.filter(([name]) => name === event).map(([, ctx]) => ctx);
}

beforeEach(() => {
  vi.clearAllMocks();
  // Only the clock is faked: stranded reservations age by wall time, promises run normally.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T20:57:00Z'));
  mocks.workspaceRead.mockImplementation(async () => workspaceFile(8 * 1024));
  mocks.getFile.mockResolvedValue({ file: { sizeBytes: 4 * 1024 }, tags: [] });
  mocks.upload.mockResolvedValue({
    id: 'file',
    filename: 'proposal.md',
    mimeType: 'text/markdown',
    sizeBytes: 8 * 1024,
  });
  mocks.replace.mockResolvedValue({ id: 'file', filename: 'proposal.md', sizeBytes: 8 * 1024 });
});

afterEach(() => {
  // Age out anything a test stranded on purpose, so the next test starts with an empty budget.
  vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
  acquireLibraryMemory()();
  vi.useRealTimers();
});

describe('a stranded Library reservation', () => {
  it('does not refuse a small MCP upload when the stranded holder is a small download', async () => {
    // A download whose R2 load never settles: its request is gone, its release never runs.
    mocks.download.mockImplementationOnce(never);
    void handleDownloadLibraryFile(1, { fileId: 'file' }, token, env);
    await settle();
    expect(mocks.download).toHaveBeenCalledOnce();
    // The stranded bytes are real: a whole-budget reservation is still refused.
    expect(() => acquireLibraryMemory()).toThrow(/in use by 1 other transfer/);

    const upload = await handleUploadToLibrary(1, { filePath: 'notes/proposal.md' }, token, env);
    expect(upload.error).toBeUndefined();
    expect(mocks.upload).toHaveBeenCalledOnce();

    const replace = await handleReplaceLibraryFile(
      2,
      { fileId: 'file', filePath: 'notes/proposal.md' },
      token,
      env
    );
    expect(replace.error).toBeUndefined();
    expect(mocks.replace).toHaveBeenCalledOnce();
  });

  it('stops blocking once it outlives its hold budget, and the expiry is logged', async () => {
    // An MCP upload without Content-Length reserves the whole budget; its write never settles.
    mocks.workspaceRead.mockImplementationOnce(async () => workspaceFile(8, { declared: null }));
    mocks.upload.mockImplementationOnce(never);
    void handleUploadToLibrary(1, { filePath: 'stuck.md' }, token, env);
    await settle();
    expect(mocks.upload).toHaveBeenCalledOnce();

    // Inside its budget it is a live transfer, and a refusal says who holds what.
    vi.setSystemTime(Date.now() + MCP_WRITE_HOLD_MS - 1);
    const refused = await handleUploadToLibrary(2, { filePath: 'proposal.md' }, token, env);
    expect(refused.error).toEqual({
      code: -32603,
      message:
        'Library transfer capacity on this API server is in use by 1 other transfer(s) in ' +
        'progress (50.0 MiB of 50.0 MiB reserved; oldest: MCP upload, 600s). This transfer ' +
        'needs 0.26 MiB. Please retry shortly.', // 8 KiB file + 256 KiB transfer overhead
      data: { httpStatus: 429, retryable: true },
    });
    expect(eventLogged('library_memory.refused')).toEqual([
      expect.objectContaining({
        holder: 'MCP upload',
        reservedBytes: LIBRARY_MEMORY_BUDGET_BYTES,
        holders: [
          {
            holder: 'MCP upload',
            bytes: LIBRARY_MEMORY_BUDGET_BYTES,
            ageMs: MCP_WRITE_HOLD_MS - 1,
          },
        ],
      }),
    ]);
    expect(eventLogged('library_memory.reservation_expired')).toEqual([]);

    // At its budget the reservation is presumed stranded and released by the backstop.
    vi.setSystemTime(Date.now() + 1);
    const accepted = await handleUploadToLibrary(3, { filePath: 'proposal.md' }, token, env);
    expect(accepted.error).toBeUndefined();
    expect(eventLogged('library_memory.reservation_expired')).toEqual([
      {
        holder: 'MCP upload',
        bytes: LIBRARY_MEMORY_BUDGET_BYTES,
        ageMs: MCP_WRITE_HOLD_MS,
        maxHoldMs: MCP_WRITE_HOLD_MS,
        action: 'released_by_backstop',
      },
    ]);
  });

  it('still refuses genuine contention: a live 50 MiB upload against a small one in flight', async () => {
    let finishWrite!: () => void;
    mocks.upload.mockImplementationOnce(
      () => new Promise((resolve) => (finishWrite = () => resolve({ id: 'small' })))
    );
    const small = handleUploadToLibrary(1, { filePath: 'small.md' }, token, env);
    await settle();
    expect(mocks.upload).toHaveBeenCalledOnce();

    const cancel = vi.fn();
    mocks.workspaceRead.mockImplementationOnce(async () =>
      workspaceFile(0, { declared: LIBRARY_MEMORY_BUDGET_BYTES, cancel })
    );
    const large = await handleUploadToLibrary(2, { filePath: 'large.bin' }, token, env);
    expect(large.error).toMatchObject({ data: { httpStatus: 429, retryable: true } });
    expect(large.error?.message).toMatch(/oldest: MCP upload, 0s\). This transfer needs 50\.0 MiB/);
    // Refused on headers alone: the 50 MiB body is never read.
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.upload).toHaveBeenCalledOnce();

    finishWrite();
    expect((await small).error).toBeUndefined();
  });

  it('refuses a workspace body larger than the length it declared', async () => {
    mocks.workspaceRead.mockImplementationOnce(async () => workspaceFile(4096, { declared: 16 }));
    const result = await handleUploadToLibrary(1, { filePath: 'liar.md' }, token, env);
    expect(result.error?.message).toBe('Failed to upload to library');
    expect(uploadFailure()).toBe('Error: File too large: 4096 bytes exceeds maximum 16');
    expect(mocks.upload).not.toHaveBeenCalled();
    // The reservation was returned with the failure.
    acquireLibraryMemory()();
  });

  it('stops reading a workspace body as soon as it passes its declared length', async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const endless = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1024));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    mocks.workspaceRead.mockImplementationOnce(
      async () => new Response(endless, { headers: { 'Content-Length': '1536' } })
    );
    const result = await handleUploadToLibrary(1, { filePath: 'liar.md' }, token, env);
    expect(result.error?.message).toBe('Failed to upload to library');
    expect(uploadFailure()).toBe('Error: File too large: 2048 bytes exceeds maximum 1536');
    // Two 1 KiB chunks pass 1.5 KiB: the read stops there instead of buffering forever.
    expect(pulls).toBeLessThanOrEqual(3);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.upload).not.toHaveBeenCalled();
    acquireLibraryMemory()();
  });

  it('reserves the whole budget for a content-encoded workspace body', async () => {
    const stranded = acquireLibraryMemory(4 * 1024, { holder: 'library preview' });
    const cancel = vi.fn();
    mocks.workspaceRead.mockImplementationOnce(async () => {
      const response = workspaceFile(8, { cancel });
      response.headers.set('Content-Encoding', 'gzip');
      return response;
    });
    const result = await handleUploadToLibrary(1, { filePath: 'packed.md' }, token, env);
    expect(result.error?.message).toMatch(/oldest: library preview.*needs 50\.0 MiB/);
    expect(cancel).toHaveBeenCalledOnce();
    stranded();
  });

  it('asks the VM agent for unencoded bytes', async () => {
    await handleUploadToLibrary(1, { filePath: 'notes.md' }, token, env);
    const [, , , init] = mocks.workspaceRead.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      RequestInit,
    ];
    expect(new Headers(init.headers).get('Accept-Encoding')).toBe('identity');
  });

  it('expires a stranded MCP download after its download-plus-transfer budget', async () => {
    mocks.getFile.mockResolvedValueOnce({
      file: { sizeBytes: LIBRARY_MEMORY_BUDGET_BYTES },
      tags: [],
    });
    mocks.download.mockImplementationOnce(never);
    void handleDownloadLibraryFile(1, { fileId: 'big' }, token, env);
    await settle();
    // max(10 min floor, 2 × (60 s download timeout + 60 s transfer timeout))
    vi.setSystemTime(Date.now() + MCP_WRITE_HOLD_MS - 1);
    expect(() => acquireLibraryMemory(1)).toThrow(/oldest: MCP download/);
    vi.setSystemTime(Date.now() + 1);
    acquireLibraryMemory(1)();
    expect(eventLogged('library_memory.reservation_expired')).toEqual([
      expect.objectContaining({ holder: 'MCP download', maxHoldMs: MCP_WRITE_HOLD_MS }),
    ]);
  });

  it('answers not found for a missing file before reserving anything', async () => {
    mocks.getFile.mockRejectedValueOnce(
      Object.assign(new Error('File not found'), { statusCode: 404 })
    );
    const result = await handleDownloadLibraryFile(1, { fileId: 'gone' }, token, env);
    expect(result.error).toMatchObject({ message: 'File not found in library' });
    expect(mocks.download).not.toHaveBeenCalled();
    acquireLibraryMemory()();
  });

  it('reserves an MCP download by its stored size and bounds the load by it', async () => {
    mocks.download.mockImplementationOnce(never);
    void handleDownloadLibraryFile(1, { fileId: 'file' }, token, env);
    await settle();
    expect(mocks.download).toHaveBeenCalledWith({}, {}, 'test-only', 'project', 'file', 4 * 1024);
    // A small download leaves room for another small transfer.
    acquireLibraryMemory(1024)();
  });
});

describe('debug package capture', () => {
  const capture = () =>
    captureDebugPackage(env, { id: 'node', status: 'running' }, {} as NodeAccess, {
      operationsProjectId: 'project',
      actorUserId: 'user',
      taskId: 'task',
      encryptionKey: 'test-only',
      settings: { debugPackageMaxBytes: 1024, debugPackageRetentionDays: 7 } as FleetOpsSettings,
    });
  const archive = (bytes: number, declared: number | null) =>
    new Response(new Uint8Array(bytes), {
      headers: declared === null ? {} : { 'Content-Length': String(declared) },
    });

  it('captures a package that declares its size while a small transfer is stranded', async () => {
    const stranded = acquireLibraryMemory(4 * 1024, { holder: 'library preview' });
    mocks.diagnostic.mockResolvedValueOnce({ status: 'ok', value: archive(4, 4) });
    mocks.upload.mockResolvedValueOnce({ id: 'archive', directory: '/debug-packages/node/' });
    expect(await capture()).toMatchObject({ status: 'ok', sizeBytes: 4 });
    stranded();
  });

  it.each([
    ['undeclared', null],
    ['an empty Content-Length', ''],
    ['a non-decimal Content-Length', '4e0'],
  ])('still reserves the whole budget when the size is %s', async (_label, header) => {
    const stranded = acquireLibraryMemory(4 * 1024, { holder: 'library preview' });
    const headers: Record<string, string> = header === null ? {} : { 'Content-Length': header };
    mocks.diagnostic.mockResolvedValueOnce({
      status: 'ok',
      value: new Response(new Uint8Array(4), { headers }),
    });
    await expect(capture()).rejects.toThrow(/oldest: library preview/);
    stranded();
  });

  it('still reserves the whole budget when the archive is content-encoded', async () => {
    const stranded = acquireLibraryMemory(4 * 1024, { holder: 'library preview' });
    mocks.diagnostic.mockResolvedValueOnce({
      status: 'ok',
      value: new Response(new Uint8Array(4), {
        headers: { 'Content-Length': '4', 'Content-Encoding': 'gzip' },
      }),
    });
    await expect(capture()).rejects.toThrow(/oldest: library preview/);
    stranded();
  });

  it('refuses a body longer than its declared length', async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(16));
          controller.close();
        },
      }),
      { headers: { 'Content-Length': '4' } }
    );
    mocks.diagnostic.mockResolvedValueOnce({ status: 'ok', value: response });
    await expect(capture()).rejects.toThrow('Debug package body exceeded its declared 4 bytes');
    expect(mocks.upload).not.toHaveBeenCalled();
    acquireLibraryMemory()();
  });
});

describe('default backstop', () => {
  it('expires a holder that did not state a budget after the default', () => {
    acquireLibraryMemory(); // stranded, no budget given
    vi.setSystemTime(Date.now() + DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS - 1);
    expect(() => acquireLibraryMemory(1)).toThrow(/oldest: unspecified/);
    vi.setSystemTime(Date.now() + 1);
    acquireLibraryMemory(1)();
  });
});
