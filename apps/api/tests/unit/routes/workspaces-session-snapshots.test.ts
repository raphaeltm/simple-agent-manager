import { drizzle } from 'drizzle-orm/d1';
import type { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { workspacesRoutes } from '../../../src/routes/workspaces';
import { updateAdminSettings } from '../../../src/services/admin-settings';
import { createAdminSettingsEnv } from '../../helpers/admin-settings-env';
import { createRouteTestApp } from './route-test-app';

const mocks = vi.hoisted(() => ({
  completeSessionSnapshot: vi.fn(),
  ensureSessionSnapshotUploadRelay: vi.fn(),
  generateSessionSnapshotDirectUploadUrl: vi.fn(),
  getRestorableSessionSnapshot: vi.fn(),
  prepareSessionSnapshot: vi.fn(),
  recordSessionSnapshotArtifactAuthorization: vi.fn(),
  recordSessionSnapshotCaptureFailure: vi.fn(),
  recordSessionSnapshotProgress: vi.fn(),
  recordSessionSnapshotRestoreResult: vi.fn(),
  resolveSessionSnapshotUploadTargets: vi.fn(),
  sessionSnapshotDirectUploadAvailable: vi.fn(),
  verifyCallbackToken: vi.fn(),
  verifySessionSnapshotRelayAuthorization: vi.fn(),
  persistError: vi.fn(),
}));

vi.mock('drizzle-orm/d1');
vi.mock('../../../src/services/observability-errors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/observability-errors')>()),
  persistError: mocks.persistError,
}));
vi.mock('../../../src/middleware/auth', () => ({
  requireAuth: () => vi.fn((c: any, next: any) => next()),
  requireApproved: () => vi.fn((c: any, next: any) => next()),
  getUserId: () => 'user-1',
  getAuth: () => ({ user: { id: 'user-1', name: 'User', email: 'user@example.com' } }),
}));
vi.mock('../../../src/services/jwt', () => ({
  verifyCallbackToken: mocks.verifyCallbackToken,
  signCallbackToken: vi.fn(),
  signCurrentWorkspaceCallbackToken: vi.fn(),
}));
vi.mock('../../../src/services/session-snapshots', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/session-snapshots')>();
  return {
    ...actual,
    completeSessionSnapshot: mocks.completeSessionSnapshot,
    getRestorableSessionSnapshot: mocks.getRestorableSessionSnapshot,
    prepareSessionSnapshot: mocks.prepareSessionSnapshot,
    recordSessionSnapshotArtifactAuthorization: mocks.recordSessionSnapshotArtifactAuthorization,
    recordSessionSnapshotCaptureFailure: mocks.recordSessionSnapshotCaptureFailure,
    recordSessionSnapshotProgress: mocks.recordSessionSnapshotProgress,
    recordSessionSnapshotRestoreResult: mocks.recordSessionSnapshotRestoreResult,
  };
});
vi.mock('../../../src/services/session-snapshot-direct-upload', () => ({
  generateSessionSnapshotDirectUploadUrl: mocks.generateSessionSnapshotDirectUploadUrl,
  sessionSnapshotDirectUploadAvailable: mocks.sessionSnapshotDirectUploadAvailable,
}));
vi.mock('../../../src/services/session-snapshot-upload-relay', () => ({
  ensureSessionSnapshotUploadRelay: mocks.ensureSessionSnapshotUploadRelay,
  resolveSessionSnapshotUploadTargets: mocks.resolveSessionSnapshotUploadTargets,
  SESSION_SNAPSHOT_RELAY_AUTHORIZATION_HEADER: 'X-SAM-Relay-Authorization',
  SESSION_SNAPSHOT_RELAY_NODE_ID_HEADER: 'X-SAM-Relay-Node-ID',
  verifySessionSnapshotRelayAuthorization: mocks.verifySessionSnapshotRelayAuthorization,
}));

function makeDb(
  workspace: Record<string, unknown>,
  authorization: Record<string, unknown> | null = {
    generation: 'generation-1',
    authorizedHomeBytes: 4,
    authorizedHomeSha256: HOME_SHA256,
    authorizedWipBytes: 3,
    authorizedWipSha256: WIP_SHA256,
  }
) {
  return {
    select: vi.fn((selection?: Record<string, unknown>) => ({
      from: vi.fn(() => {
        const isWorkspaceGuard = !!selection && Object.hasOwn(selection, 'nodeStatus');
        const query = {
          leftJoin: vi.fn(() => query),
          where: vi.fn(() => ({
            limit: vi.fn(async () => [workspace]),
            get: vi.fn(async () => (isWorkspaceGuard ? workspace : authorization)),
          })),
        };
        return query;
      }),
    })),
  };
}

const HOME_SHA256 = '4ea140588150773ce3aace786aeef7f4049ce100fa649c94fbbddb960f1da942';
const WIP_SHA256 = '32e4caaf6344aea2380a7f150312f351897e2dc23de446b4e9c418298d1cbc97';
const BASE_COMMIT = 'f967ae394bed2c21f100f6cad23e3a2897caf65a';

function checksumBytes(hex: string): ArrayBuffer {
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16)).buffer;
}

describe('workspaces session snapshot callback routes', () => {
  let app: Hono<{ Bindings: Env }>;
  const r2 = {
    put: vi.fn(),
    get: vi.fn(),
    head: vi.fn(),
  };
  const runtimeBindings = {
    // A settings table that can be read and holds nothing, as on most installations. The
    // drizzle mock above answers every other query.
    DATABASE: createAdminSettingsEnv().env.DATABASE,
    R2: r2,
    ENCRYPTION_KEY: 'enc-key',
    SESSION_SNAPSHOT_R2_PREFIX: 'test-snapshots',
    SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: '1024',
  } as unknown as Env;
  const workspace = {
    id: 'WS_1',
    nodeId: 'node-1',
    projectId: 'project-1',
    userId: 'user-1',
    chatSessionId: 'chat-1',
    status: 'running',
    nodeStatus: 'running',
    callbackGeneration: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (drizzle as any).mockReturnValue(makeDb(workspace));
    mocks.verifyCallbackToken.mockResolvedValue({
      workspace: 'WS_1',
      type: 'callback',
      scope: 'workspace',
    });
    mocks.sessionSnapshotDirectUploadAvailable.mockReturnValue(true);
    mocks.generateSessionSnapshotDirectUploadUrl.mockResolvedValue(
      'https://account.r2.cloudflarestorage.com/test-snapshots/upload'
    );
    mocks.verifySessionSnapshotRelayAuthorization.mockResolvedValue(undefined);
    mocks.recordSessionSnapshotArtifactAuthorization.mockResolvedValue(true);
    mocks.recordSessionSnapshotCaptureFailure.mockResolvedValue(true);
    mocks.recordSessionSnapshotProgress.mockResolvedValue(true);
    mocks.resolveSessionSnapshotUploadTargets.mockImplementation(
      async (_env: Env, input: { directUploadSupported: boolean }) => ({
        upload: input.directUploadSupported
          ? {
              home: '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
              wip: '/api/workspaces/WS_1/session-snapshot/artifacts/wip?chatSessionId=chat-1&generation=generation-1',
            }
          : {
              home: 'https://relay.example.test/legacy-home',
              wip: 'https://relay.example.test/legacy-wip',
            },
        directUpload: {
          home: '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
          wip: '/api/workspaces/WS_1/session-snapshot/artifacts/wip/upload-url?chatSessionId=chat-1&generation=generation-1',
        },
        needsRelayProvisioning: false,
      })
    );
    mocks.prepareSessionSnapshot.mockResolvedValue({
      snapshotId: 'snapshot-1',
      generation: 'generation-1',
      expiresAt: '2026-07-18T00:00:00.000Z',
      config: {
        ttlDays: 7,
        totalBudgetBytes: 1024,
        entryThresholdBytes: 512,
        transferIdleTimeoutMs: 30000,
        jsonBodyMaxBytes: 262144,
        r2Prefix: 'test-snapshots',
      },
      keys: {
        home: 'test-snapshots/chat-1/generation-1/home.tar',
        wip: 'test-snapshots/chat-1/generation-1/wip.bundle',
        manifest: 'test-snapshots/chat-1/generation-1/manifest.json',
      },
    });

    app = createRouteTestApp('/api/workspaces', workspacesRoutes);
  });

  it('routes a legacy agent upload through a current same-user relay', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/prepare',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-session-1',
          runtime: 'cf-container',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      snapshotId: 'snapshot-1',
      generation: 'generation-1',
      config: {
        homeCompression: 'zstd',
        uncompressedMaxBytes: 2048 * 1024 * 1024,
        // The save limits reach the agent unchanged: it sizes the archive from these.
        ttlDays: 7,
        totalBudgetBytes: 1024,
        entryThresholdBytes: 512,
      },
      upload: {
        home: 'https://relay.example.test/legacy-home',
        wip: 'https://relay.example.test/legacy-wip',
      },
      directUpload: {
        home: '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
        wip: '/api/workspaces/WS_1/session-snapshot/artifacts/wip/upload-url?chatSessionId=chat-1&generation=generation-1',
      },
    });
    expect(mocks.prepareSessionSnapshot).toHaveBeenCalledWith(expect.anything(), runtimeBindings, {
      workspaceId: 'WS_1',
      nodeId: 'node-1',
      projectId: 'project-1',
      userId: 'user-1',
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-session-1',
      runtime: 'cf-container',
      callbackGeneration: null,
    });
    expect(mocks.resolveSessionSnapshotUploadTargets).toHaveBeenCalledWith(
      runtimeBindings,
      expect.objectContaining({
        userId: 'user-1',
        directUploadSupported: false,
        sourceNodeId: 'node-1',
      })
    );
  });

  it('returns 410 and does not prepare a snapshot when the callback workspace is stopped', async () => {
    (drizzle as any).mockReturnValue(makeDb({ ...workspace, status: 'stopped' }));

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/prepare',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-session-1',
          runtime: 'cf-container',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(410);
    expect(mocks.prepareSessionSnapshot).not.toHaveBeenCalled();
  });

  it('does not provision a relay when the agent advertises direct uploads', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/prepare',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-session-1',
          runtime: 'vm',
          directUploadSupported: true,
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      upload: {
        home: '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
      },
      directUpload: {
        home: '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
      },
    });
    expect(mocks.resolveSessionSnapshotUploadTargets).toHaveBeenCalledWith(
      runtimeBindings,
      expect.objectContaining({ directUploadSupported: true, sourceNodeId: 'node-1' })
    );
    expect(mocks.ensureSessionSnapshotUploadRelay).not.toHaveBeenCalled();
  });

  it('records vm-agent snapshot progress for the current capture generation', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/progress',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          generation: 'generation-1',
          step: 'home-walk',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(204);
    expect(mocks.recordSessionSnapshotProgress).toHaveBeenCalledWith(expect.anything(), {
      chatSessionId: 'chat-1',
      generation: 'generation-1',
    });
  });

  it('rejects snapshot progress for a stale capture generation', async () => {
    mocks.recordSessionSnapshotProgress.mockResolvedValueOnce(false);
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/progress',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          generation: 'generation-old',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(409);
  });

  it('records vm-agent snapshot failure for the current capture generation', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/failure',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          generation: 'generation-1',
          error: 'snapshot control plane returned HTTP 400: checksum mismatch',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(204);
    expect(mocks.recordSessionSnapshotCaptureFailure).toHaveBeenCalledWith(
      expect.anything(),
      runtimeBindings,
      {
        chatSessionId: 'chat-1',
        generation: 'generation-1',
        error: 'snapshot control plane returned HTTP 400: checksum mismatch',
      }
    );
  });

  it('rejects snapshot failure for a stale capture generation', async () => {
    mocks.recordSessionSnapshotCaptureFailure.mockResolvedValueOnce(false);
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/failure',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          generation: 'generation-old',
          error: 'capture failed',
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(409);
  });

  it('offloads one relay replacement when a legacy node has no current peer', async () => {
    mocks.resolveSessionSnapshotUploadTargets.mockResolvedValueOnce({
      upload: {
        home: '/api/workspaces/WS_1/session-snapshot/artifacts/home',
        wip: '/api/workspaces/WS_1/session-snapshot/artifacts/wip',
      },
      directUpload: {
        home: '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url',
        wip: '/api/workspaces/WS_1/session-snapshot/artifacts/wip/upload-url',
      },
      needsRelayProvisioning: true,
    });
    mocks.ensureSessionSnapshotUploadRelay.mockResolvedValue(undefined);
    const waits: Promise<unknown>[] = [];
    const request = new Request(
      'https://api.example.test/api/workspaces/WS_1/session-snapshot/prepare',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ chatSessionId: 'chat-1', runtime: 'vm' }),
      }
    );

    const res = await app.fetch(request, runtimeBindings, {
      waitUntil: (promise) => waits.push(promise),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext);
    await Promise.all(waits);

    expect(res.status).toBe(200);
    expect(mocks.ensureSessionSnapshotUploadRelay).toHaveBeenCalledWith(runtimeBindings, {
      userId: 'user-1',
      sourceNodeId: 'node-1',
      projectId: 'project-1',
    });
    expect(waits).toHaveLength(1);
  });

  it('authorizes a checksum-bound direct R2 upload for the current capture', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sizeBytes: 777, sha256: HOME_SHA256, checksumHeader: true }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      uploadUrl: 'https://account.r2.cloudflarestorage.com/test-snapshots/upload',
    });
    expect(mocks.generateSessionSnapshotDirectUploadUrl).toHaveBeenCalledWith(runtimeBindings, {
      key: 'test-snapshots/chat-1/generation-1/home.tar',
      sizeBytes: 777,
      sha256: HOME_SHA256,
      contentType: 'application/x-tar',
      checksumHeader: true,
      // The box's per-uploader slot limit keys on the snapshot's workspace.
      owner: { workspaceId: 'WS_1', userId: 'user-1', projectId: 'project-1' },
    });
    expect(mocks.recordSessionSnapshotArtifactAuthorization).toHaveBeenCalledWith(
      expect.anything(),
      {
        chatSessionId: 'chat-1',
        generation: 'generation-1',
        artifact: 'home',
        sizeBytes: 777,
        sha256: HOME_SHA256,
      }
    );
    expect(mocks.verifySessionSnapshotRelayAuthorization).toHaveBeenCalledWith(
      runtimeBindings,
      'user-1',
      'project-1',
      undefined,
      undefined,
      'node-1'
    );
  });

  describe('the save size limit on every route that enforces it', () => {
    const MIB = 1024 * 1024;
    const GIB = 1024 * MIB;

    /** An installation with its own settings table and no size variable. */
    async function installation(savedMaxMb?: number): Promise<Env> {
      const env = {
        ...runtimeBindings,
        ...createAdminSettingsEnv().env,
        SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: undefined,
      } as Env;
      if (savedMaxMb !== undefined) {
        await updateAdminSettings(env, {
          changes: [{ name: 'sessionSnapshots.saveMaxMb', value: savedMaxMb }] as never,
          actorUserId: 'admin',
        });
      }
      return env;
    }

    const uploadLink = (env: Env, sizeBytes: number) =>
      app.request(
        '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ sizeBytes, sha256: HOME_SHA256, checksumHeader: true }),
        },
        env
      );

    // The route decides from the declared length before it reads the body.
    const relayedUpload = (env: Env, contentLength: number) =>
      app.request(
        '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
        {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer callback-token',
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(contentLength),
            'X-SAM-Content-SHA256': HOME_SHA256,
          },
          body: 'home',
        },
        env
      );

    // The archive and the repository bundle share the limit, so the check is on their sum.
    const complete = (env: Env, homeBytes: number, wipBytes: number) => {
      r2.head.mockImplementation(async (key: string) =>
        key.endsWith('home.tar')
          ? { size: homeBytes, checksums: { sha256: checksumBytes(HOME_SHA256) } }
          : key.endsWith('wip.bundle')
            ? { size: wipBytes, checksums: { sha256: checksumBytes(WIP_SHA256) } }
            : null
      );
      return app.request(
        '/api/workspaces/WS_1/session-snapshot/complete',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chatSessionId: 'chat-1',
            agentSessionId: 'agent-session-1',
            generation: 'generation-1',
            runtime: 'vm',
            status: 'available',
            degradation: 'none',
            baseCommit: BASE_COMMIT,
            manifest: {
              version: 1,
              chatSessionId: 'chat-1',
              workspaceId: 'WS_1',
              agentSessionId: 'agent-session-1',
              acpSessionId: 'acp-session-1',
              agentType: 'claude-code',
              baseCommit: BASE_COMMIT,
              git: { branch: 'main', detached: false },
              status: 'available',
              degradation: 'none',
              skipped: [],
              artifacts: {
                home: { sizeBytes: homeBytes, sha256: HOME_SHA256 },
                wip: { sizeBytes: wipBytes, sha256: WIP_SHA256 },
              },
              createdAt: '2026-12-28T00:00:00.000Z',
            },
          }),
        },
        env
      );
    };

    it('authorizes a 300 MiB artifact under the default save limit and refuses one over it', async () => {
      // No variable and no saved setting: the 1 GiB default decides. 300 MiB was refused when
      // the default was 256 MiB.
      const env = await installation();
      expect((await uploadLink(env, 300 * MIB)).status).toBe(200);
      expect((await uploadLink(env, GIB)).status).toBe(200);
      expect(mocks.generateSessionSnapshotDirectUploadUrl).toHaveBeenCalledTimes(2);

      expect((await uploadLink(env, GIB + 1)).status).toBe(400);
      expect(mocks.generateSessionSnapshotDirectUploadUrl).toHaveBeenCalledTimes(2);
      expect(mocks.recordSessionSnapshotArtifactAuthorization).toHaveBeenCalledTimes(2);
    });

    it('relays a 300 MiB upload under the default save limit and refuses one over it', async () => {
      const env = await installation();
      expect((await relayedUpload(env, 300 * MIB)).status).toBe(200);
      expect((await relayedUpload(env, GIB)).status).toBe(200);
      expect(r2.put).toHaveBeenCalledTimes(2);

      const tooLarge = await relayedUpload(env, GIB + 1);
      expect(tooLarge.status).toBe(400);
      await expect(tooLarge.json()).resolves.toMatchObject({
        message: 'Snapshot artifact exceeds configured total budget',
      });
      expect(r2.put).toHaveBeenCalledTimes(2);
    });

    it('completes a save that fills the default 1 GiB limit and refuses one byte more', async () => {
      const env = await installation();
      // 770 MB of agent state, the size that failed three sleeps under the 256 MiB limit.
      expect((await complete(env, 770 * 1000 * 1000, 20 * MIB)).status).toBe(200);
      expect((await complete(env, GIB - 3, 3)).status).toBe(200);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(2);
      expect(mocks.completeSessionSnapshot).toHaveBeenLastCalledWith(
        expect.anything(),
        env,
        expect.objectContaining({ artifactSizes: { homeBytes: GIB - 3, wipBytes: 3 } })
      );

      const over = await complete(env, GIB - 3, 4);
      expect(over.status).toBe(400);
      await expect(over.json()).resolves.toMatchObject({
        message: 'Snapshot artifacts exceed configured total budget',
      });
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(2);
    });

    it('accepts a 1.5 GiB save on all three routes once an admin has saved 2048 MB', async () => {
      const env = await installation(2048);
      const size = 1536 * MIB;
      expect((await uploadLink(env, size)).status).toBe(200);
      expect((await relayedUpload(env, size)).status).toBe(200);
      expect((await complete(env, size, 3)).status).toBe(200);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(1);

      // The saved size is the limit, not the absence of one.
      expect((await uploadLink(env, 2 * GIB + 1)).status).toBe(400);
      expect((await relayedUpload(env, 2 * GIB + 1)).status).toBe(400);
      expect((await complete(env, 2 * GIB - 2, 3)).status).toBe(400);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(1);

      // Control: the same sizes on an installation that saved nothing.
      const defaults = await installation();
      expect((await uploadLink(defaults, size)).status).toBe(400);
      expect((await relayedUpload(defaults, size)).status).toBe(400);
      expect((await complete(defaults, size, 3)).status).toBe(400);
    });

    it('refuses a 300 MiB save on all three routes once an admin has saved 256 MB', async () => {
      const env = await installation(256);
      expect((await uploadLink(env, 300 * MIB)).status).toBe(400);
      expect((await relayedUpload(env, 300 * MIB)).status).toBe(400);
      expect((await complete(env, 300 * MIB, 3)).status).toBe(400);
      expect(mocks.generateSessionSnapshotDirectUploadUrl).not.toHaveBeenCalled();
      expect(r2.put).not.toHaveBeenCalled();
      expect(mocks.completeSessionSnapshot).not.toHaveBeenCalled();

      // Control: a save that fits the saved size goes through on each route.
      expect((await uploadLink(env, 256 * MIB)).status).toBe(200);
      expect((await relayedUpload(env, 256 * MIB)).status).toBe(200);
      expect((await complete(env, 256 * MIB - 3, 3)).status).toBe(200);
    });

    /** The capture row as `prepare` left it when the save limit was `budgetMb`. */
    function capturePreparedUnder(budgetMb: number | null): void {
      (drizzle as any).mockReturnValue(
        makeDb(workspace, {
          generation: 'generation-1',
          authorizedHomeBytes: 4,
          authorizedHomeSha256: HOME_SHA256,
          authorizedWipBytes: 3,
          authorizedWipSha256: WIP_SHA256,
          captureBudgetBytes: budgetMb === null ? null : budgetMb * MIB,
        })
      );
    }

    it('keeps the limit a capture was given when an admin lowers the size while it runs', async () => {
      // The agent was told 1024 MB and packed 300 MiB. The admin saved 256 MB meanwhile.
      const env = await installation(256);
      capturePreparedUnder(1024);
      expect((await uploadLink(env, 300 * MIB)).status).toBe(200);
      expect((await relayedUpload(env, 300 * MIB)).status).toBe(200);
      expect((await complete(env, 300 * MIB, 3)).status).toBe(200);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(1);

      // The limit it was given is still a limit.
      expect((await uploadLink(env, GIB + 1)).status).toBe(400);
      expect((await relayedUpload(env, GIB + 1)).status).toBe(400);
      expect((await complete(env, GIB - 2, 3)).status).toBe(400);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(1);

      // Control: a capture with no recorded limit is held to the setting as it is now.
      capturePreparedUnder(null);
      expect((await uploadLink(env, 300 * MIB)).status).toBe(400);
      expect((await relayedUpload(env, 300 * MIB)).status).toBe(400);
      expect((await complete(env, 300 * MIB, 3)).status).toBe(400);
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(1);
    });

    it('does not widen a running capture when an admin raises the size', async () => {
      // The agent was told 256 MB. A later 2048 MB applies from the next capture.
      const env = await installation(2048);
      capturePreparedUnder(256);
      expect((await uploadLink(env, 300 * MIB)).status).toBe(400);
      expect((await relayedUpload(env, 300 * MIB)).status).toBe(400);
      expect((await complete(env, 300 * MIB, 3)).status).toBe(400);
      expect(mocks.completeSessionSnapshot).not.toHaveBeenCalled();

      expect((await uploadLink(env, 256 * MIB)).status).toBe(200);
      expect((await relayedUpload(env, 256 * MIB)).status).toBe(200);
      expect((await complete(env, 256 * MIB - 3, 3)).status).toBe(200);
    });

    it('lets a saved size win over the older variable', async () => {
      const env = { ...(await installation(512)), SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES: '1024' };
      expect((await uploadLink(env as Env, 300 * MIB)).status).toBe(200);
      expect((await relayedUpload(env as Env, 300 * MIB)).status).toBe(200);
      expect((await complete(env as Env, 300 * MIB, 3)).status).toBe(200);
    });
  });

  it('verifies the current relay node independently from the workspace bearer', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home/upload-url?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer workspace-token',
          'Content-Type': 'application/json',
          'X-SAM-Relay-Node-ID': 'relay-node',
          'X-SAM-Relay-Authorization': 'Bearer relay-node-token',
        },
        body: JSON.stringify({ sizeBytes: 777, sha256: HOME_SHA256 }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    expect(mocks.verifySessionSnapshotRelayAuthorization).toHaveBeenCalledWith(
      runtimeBindings,
      'user-1',
      'project-1',
      'relay-node',
      'Bearer relay-node-token',
      'node-1'
    );
  });

  it('uploads artifacts to server-derived R2 keys and rejects oversized content-lengths', async () => {
    const ok = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/octet-stream',
          'Content-Length': '4',
          'X-SAM-Content-SHA256': HOME_SHA256,
        },
        body: 'home',
      },
      runtimeBindings
    );

    expect(ok.status).toBe(200);
    expect(r2.put).toHaveBeenCalledWith(
      'test-snapshots/chat-1/generation-1/home.tar',
      expect.anything(),
      expect.objectContaining({
        httpMetadata: { contentType: 'application/x-tar' },
        sha256: HOME_SHA256,
      })
    );

    const tooLarge = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/wip?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Length': '1025',
          'X-SAM-Content-SHA256': WIP_SHA256,
        },
        body: 'wip',
      },
      runtimeBindings
    );
    expect(tooLarge.status).toBe(400);

    const staleGeneration = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-old',
      {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Length': '4',
          'X-SAM-Content-SHA256': HOME_SHA256,
        },
        body: 'home',
      },
      runtimeBindings
    );
    expect(staleGeneration.status).toBe(409);

    const missingHash = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'PUT',
        headers: { Authorization: 'Bearer callback-token', 'Content-Length': '4' },
        body: 'home',
      },
      runtimeBindings
    );
    expect(missingHash.status).toBe(400);
  });

  it('rejects node-scoped callback tokens before snapshot service access', async () => {
    mocks.verifyCallbackToken.mockResolvedValueOnce({
      workspace: 'WS_1',
      type: 'callback',
      scope: 'node',
    });

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/prepare',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer callback-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ chatSessionId: 'chat-1' }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(403);
    expect(mocks.prepareSessionSnapshot).not.toHaveBeenCalled();
  });

  it('rejects artifact uploads without an authoritative Content-Length', async () => {
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/artifacts/home?chatSessionId=chat-1&generation=generation-1',
      {
        method: 'PUT',
        headers: { Authorization: 'Bearer callback-token' },
        body: 'home',
      },
      runtimeBindings
    );
    expect(res.status).toBe(400);
    expect(r2.put).not.toHaveBeenCalled();
  });

  it('derives completion sizes from R2 and rejects manifest identity mismatches', async () => {
    r2.head.mockImplementation(async (key: string) =>
      key.endsWith('home.tar')
        ? { size: 4, checksums: { sha256: checksumBytes(HOME_SHA256) } }
        : key.endsWith('wip.bundle')
          ? { size: 3, checksums: { sha256: checksumBytes(WIP_SHA256) } }
          : null
    );
    const body = {
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-session-1',
      generation: 'generation-1',
      runtime: 'cf-container',
      status: 'available',
      degradation: 'none',
      baseCommit: BASE_COMMIT,
      artifactSizes: { homeBytes: 999, wipBytes: 999 },
      manifest: {
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'WS_1',
        agentSessionId: 'agent-session-1',
        acpSessionId: 'acp-session-1',
        agentType: 'openai-codex',
        baseCommit: BASE_COMMIT,
        git: {
          branch: 'sam/saved-task',
          upstream: 'origin/sam/saved-task',
          remote: 'origin',
          detached: false,
        },
        status: 'available',
        degradation: 'none',
        skipped: [],
        artifacts: {
          home: { sizeBytes: 4, sha256: HOME_SHA256 },
          wip: { sizeBytes: 3, sha256: WIP_SHA256 },
        },
        createdAt: '2026-07-11T00:00:00.000Z',
      },
    };
    const ok = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      runtimeBindings
    );
    expect(ok.status).toBe(200);
    expect(mocks.completeSessionSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      runtimeBindings,
      expect.objectContaining({
        baseCommit: BASE_COMMIT,
        artifactSizes: { homeBytes: 4, wipBytes: 3 },
        manifest: expect.objectContaining({
          git: {
            branch: 'sam/saved-task',
            upstream: 'origin/sam/saved-task',
            remote: 'origin',
            detached: false,
          },
        }),
      })
    );

    const baseCommitMismatch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          baseCommit: 'different-commit',
        }),
      },
      runtimeBindings
    );
    expect(baseCommitMismatch.status).toBe(400);
    await expect(baseCommitMismatch.json()).resolves.toMatchObject({
      message: 'Snapshot base commit does not match manifest',
    });

    const shortBaseCommit = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          baseCommit: 'abc123',
          manifest: { ...body.manifest, baseCommit: 'abc123' },
        }),
      },
      runtimeBindings
    );
    expect(shortBaseCommit.status).toBe(400);
    await expect(shortBaseCommit.json()).resolves.toMatchObject({
      message: 'Snapshot Git metadata requires a full Git object ID',
    });

    const customRemote = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            git: {
              branch: 'sam/saved-task',
              upstream: 'backup/sam/saved-task',
              remote: 'backup',
              detached: false,
            },
          },
        }),
      },
      runtimeBindings
    );
    expect(customRemote.status).toBe(400);
    await expect(customRemote.json()).resolves.toMatchObject({
      message: 'Snapshot Git upstream must use the canonical origin remote',
    });

    const detachedWithUpstream = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            git: {
              upstream: 'origin/sam/saved-task',
              remote: 'origin',
              detached: true,
            },
          },
        }),
      },
      runtimeBindings
    );
    expect(detachedWithUpstream.status).toBe(400);
    await expect(detachedWithUpstream.json()).resolves.toMatchObject({
      message: 'Detached snapshot Git state cannot include upstream metadata',
    });

    const invalidBranch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            git: { branch: '../invalid', detached: false },
          },
        }),
      },
      runtimeBindings
    );
    expect(invalidBranch.status).toBe(400);
    await expect(invalidBranch.json()).resolves.toMatchObject({
      message: 'Snapshot Git branch is invalid',
    });

    const invalidUpstream = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            git: {
              branch: 'sam/saved-task',
              upstream: 'origin/../invalid',
              remote: 'origin',
              detached: false,
            },
          },
        }),
      },
      runtimeBindings
    );
    expect(invalidUpstream.status).toBe(400);
    await expect(invalidUpstream.json()).resolves.toMatchObject({
      message: 'Snapshot Git upstream branch is invalid',
    });

    for (const degradation of [
      'wip-skipped',
      'entries-skipped',
      'agent-context-skipped',
    ] as const) {
      const degraded = await app.request(
        '/api/workspaces/WS_1/session-snapshot/complete',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...body,
            status: 'degraded',
            degradation,
            manifest: { ...body.manifest, status: 'degraded', degradation },
          }),
        },
        runtimeBindings
      );
      expect(degraded.status, degradation).toBe(200);
    }

    const mismatch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, manifest: { ...body.manifest, workspaceId: 'WS_OTHER' } }),
      },
      runtimeBindings
    );
    expect(mismatch.status).toBe(400);

    const sessionMismatch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: { ...body.manifest, agentSessionId: 'agent-session-other' },
        }),
      },
      runtimeBindings
    );
    expect(sessionMismatch.status).toBe(400);

    const incompleteHarness = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: { ...body.manifest, agentType: undefined },
        }),
      },
      runtimeBindings
    );
    expect(incompleteHarness.status).toBe(400);

    const completedBeforeFreshAttempt = mocks.completeSessionSnapshot.mock.calls.length;
    const ungrantedFreshHarness = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          runtime: 'cf-container',
          manifest: { ...body.manifest, acpSessionId: undefined, harnessResumeMode: 'fresh' },
        }),
      },
      runtimeBindings
    );
    expect(ungrantedFreshHarness.status).toBe(400);
    await expect(ungrantedFreshHarness.json()).resolves.toMatchObject({
      message: 'Fresh harness snapshot requires current startup preservation authority',
    });
    expect(mocks.completeSessionSnapshot).toHaveBeenCalledTimes(completedBeforeFreshAttempt);

    const checksumMismatch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            artifacts: {
              ...body.manifest.artifacts,
              home: { sizeBytes: 4, sha256: WIP_SHA256 },
            },
          },
        }),
      },
      runtimeBindings
    );
    expect(checksumMismatch.status).toBe(400);

    const lifecycleMismatch = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          status: 'degraded',
          degradation: 'entries-skipped',
        }),
      },
      runtimeBindings
    );
    expect(lifecycleMismatch.status).toBe(400);
  });

  it('returns the exact persisted Git state in the restore response', async () => {
    mocks.getRestorableSessionSnapshot.mockResolvedValue({
      status: 'available',
      degradation: 'none',
      baseCommit: BASE_COMMIT,
      homeR2Key: null,
      wipR2Key: null,
      manifestR2Key: 'test-snapshots/chat-1/generation-1/manifest.json',
      manifestJson: JSON.stringify({
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'WS_1',
        agentSessionId: 'agent-session-1',
        baseCommit: BASE_COMMIT,
        git: {
          branch: 'sam/saved-task',
          upstream: 'origin/sam/saved-task',
          remote: 'origin',
          detached: false,
        },
        status: 'available',
        degradation: 'none',
        skipped: [],
        artifacts: {},
        createdAt: '2026-09-21T00:00:00.000Z',
      }),
    });

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/restore?chatSessionId=chat-1',
      { headers: { Authorization: 'Bearer callback-token' } },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      available: true,
      baseCommit: BASE_COMMIT,
      manifest: {
        baseCommit: BASE_COMMIT,
        git: {
          branch: 'sam/saved-task',
          upstream: 'origin/sam/saved-task',
          remote: 'origin',
          detached: false,
        },
      },
    });
  });

  describe('compressed HOME archives', () => {
    const restoreWith = async (home: Record<string, unknown>, query: string) => {
      mocks.getRestorableSessionSnapshot.mockResolvedValue({
        status: 'available',
        degradation: 'none',
        baseCommit: BASE_COMMIT,
        snapshotGeneration: 'generation-1',
        homeR2Key: 'test-snapshots/chat-1/generation-1/home.tar',
        wipR2Key: null,
        manifestR2Key: 'test-snapshots/chat-1/generation-1/manifest.json',
        manifestJson: JSON.stringify({ version: 1, status: 'available', artifacts: { home } }),
      });
      return app.request(
        `/api/workspaces/WS_1/session-snapshot/restore?chatSessionId=chat-1${query}`,
        { headers: { Authorization: 'Bearer callback-token' } },
        runtimeBindings
      );
    };
    const compressed = { sizeBytes: 4, sha256: HOME_SHA256, compression: 'zstd' };
    const plain = { sizeBytes: 4, sha256: HOME_SHA256 };

    it.each([
      ['a compressed save to an agent that reads it', compressed, '&homeCompression=zstd'],
      ['a plain save to a current agent', plain, '&homeCompression=zstd'],
      ['a plain save to an older agent', plain, ''],
    ])('restores %s', async (_case, home, query) => {
      const res = await restoreWith(home, query);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        available: true,
        manifest: { artifacts: { home } },
        config: { homeCompression: 'zstd', uncompressedMaxBytes: 2048 * 1024 * 1024 },
      });
    });

    it('fails, instead of losing the files, when an older agent asks for a compressed save', async () => {
      const res = await restoreWith(compressed, '');
      expect(res.status).toBe(503);
    });
  });

  it('withholds the saved agent session after a fallback sleep, so the wake starts fresh', async () => {
    const manifestJson = JSON.stringify({
      version: 1,
      chatSessionId: 'chat-1',
      workspaceId: 'WS_1',
      agentSessionId: 'agent-session-1',
      acpSessionId: 'acp-session-1',
      agentType: 'claude-code',
      baseCommit: BASE_COMMIT,
      git: { branch: 'sam/saved-task', detached: false },
      status: 'degraded',
      degradation: 'home-skipped',
      skipped: [],
      artifacts: { wip: { sizeBytes: 3, sha256: WIP_SHA256 } },
      createdAt: '2026-10-04T08:10:00.000Z',
    });
    const fallbackJson = JSON.stringify({
      version: 1,
      outcome: 'slept',
      trigger: 'attempt_budget',
      blockedReason: null,
      decidedAt: '2026-10-04T08:15:00.000Z',
      episodeStartedAt: '2026-10-04T08:00:00.000Z',
      failedAttempts: 3,
      lastError: null,
      recoveryPoint: {
        generation: 'generation-1',
        commit: BASE_COMMIT,
        branch: 'sam/saved-task',
        detached: false,
        upstream: null,
        capturedAt: '2026-10-04T08:10:00.000Z',
        snapshotStatus: 'degraded',
        degradation: 'home-skipped',
        workingTreeSaved: true,
        homeSaved: false,
      },
    });
    const snapshot = {
      status: 'degraded',
      degradation: 'home-skipped',
      baseCommit: BASE_COMMIT,
      snapshotGeneration: 'generation-1',
      homeR2Key: null,
      wipR2Key: 'test-snapshots/chat-1/generation-1/wip.bundle',
      manifestR2Key: 'test-snapshots/chat-1/generation-1/manifest.json',
      manifestJson,
    };
    const restore = async () => {
      const res = await app.request(
        '/api/workspaces/WS_1/session-snapshot/restore?chatSessionId=chat-1',
        { headers: { Authorization: 'Bearer callback-token' } },
        runtimeBindings
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { manifest: Record<string, unknown> };
    };

    mocks.getRestorableSessionSnapshot.mockResolvedValue({
      ...snapshot,
      sleepFallbackJson: fallbackJson,
    });
    const afterFallback = await restore();
    expect(afterFallback.manifest).not.toHaveProperty('acpSessionId');
    expect(afterFallback.manifest).toMatchObject({
      agentType: 'claude-code',
      baseCommit: BASE_COMMIT,
      git: { branch: 'sam/saved-task' },
    });

    // Control: the same snapshot after an ordinary sleep keeps its agent session.
    mocks.getRestorableSessionSnapshot.mockResolvedValue({ ...snapshot, sleepFallbackJson: null });
    expect((await restore()).manifest).toMatchObject({ acpSessionId: 'acp-session-1' });
  });

  it('accepts direct-upload artifacts with absent R2 checksum when authorization matches', async () => {
    r2.head.mockImplementation(async (key: string) =>
      key.endsWith('home.tar') ? { size: 4, checksums: {} } : null
    );
    const body = {
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-session-1',
      generation: 'generation-1',
      runtime: 'vm',
      status: 'available',
      degradation: 'none',
      manifest: {
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'WS_1',
        agentSessionId: 'agent-session-1',
        acpSessionId: 'acp-session-1',
        agentType: 'openai-codex',
        status: 'available',
        degradation: 'none',
        skipped: [],
        artifacts: {
          home: { sizeBytes: 4, sha256: HOME_SHA256 },
        },
        createdAt: '2026-08-16T00:00:00.000Z',
      },
    };

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    expect(mocks.completeSessionSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      runtimeBindings,
      expect.objectContaining({
        artifactSizes: { homeBytes: 4 },
        artifactSha256: { homeSha256: HOME_SHA256 },
      })
    );
  });

  it('rejects absent R2 checksum distinctly when no authorization was recorded', async () => {
    (drizzle as any).mockReturnValueOnce(
      makeDb(workspace, {
        generation: 'generation-1',
        authorizedHomeBytes: null,
        authorizedHomeSha256: null,
      })
    );
    r2.head.mockImplementation(async (key: string) =>
      key.endsWith('home.tar') ? { size: 4, checksums: {} } : null
    );
    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          agentSessionId: 'agent-session-1',
          generation: 'generation-1',
          runtime: 'vm',
          status: 'available',
          degradation: 'none',
          manifest: {
            version: 1,
            chatSessionId: 'chat-1',
            workspaceId: 'WS_1',
            agentSessionId: 'agent-session-1',
            acpSessionId: 'acp-session-1',
            agentType: 'openai-codex',
            status: 'available',
            degradation: 'none',
            skipped: [],
            artifacts: {
              home: { sizeBytes: 4, sha256: HOME_SHA256 },
            },
            createdAt: '2026-08-16T00:00:00.000Z',
          },
        }),
      },
      runtimeBindings
    );

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      message:
        'Snapshot home SHA-256 is absent from upload and no authorized checksum was recorded',
    });
    expect(mocks.completeSessionSnapshot).not.toHaveBeenCalled();
  });

  it('normalizes only generated OpenCode symlink omissions after checksum verification', async () => {
    r2.head.mockImplementation(async (key: string) => ({
      size: key.endsWith('home.tar') ? 4 : 3,
      checksums: {
        sha256: checksumBytes(key.endsWith('home.tar') ? HOME_SHA256 : WIP_SHA256),
      },
    }));
    const body = {
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-session-1',
      generation: 'generation-1',
      runtime: 'vm',
      status: 'degraded',
      degradation: 'entries-skipped',
      baseCommit: 'abc123',
      manifest: {
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'WS_1',
        agentSessionId: 'agent-session-1',
        acpSessionId: 'acp-session-1',
        agentType: 'opencode',
        status: 'degraded',
        degradation: 'entries-skipped',
        skipped: [
          {
            path: '~/.config/opencode/node_modules/.bin/yaml',
            reason: 'unsupported home entry type',
            sizeBytes: 15,
          },
        ],
        artifacts: {
          home: { sizeBytes: 4, sha256: HOME_SHA256 },
          wip: { sizeBytes: 3, sha256: WIP_SHA256 },
        },
        createdAt: '2026-07-11T00:00:00.000Z',
      },
    };

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      runtimeBindings
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'available', degradation: 'none' });
    expect(mocks.completeSessionSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      runtimeBindings,
      expect.objectContaining({
        status: 'available',
        degradation: 'none',
        manifest: expect.objectContaining({
          status: 'available',
          degradation: 'none',
          skipped: [],
        }),
      })
    );

    r2.head.mockClear();
    mocks.completeSessionSnapshot.mockClear();
    const unrelatedSkip = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...body,
          manifest: {
            ...body.manifest,
            skipped: [{ path: '~/.ssh/id_ed25519', reason: 'unsupported home entry type' }],
          },
        }),
      },
      runtimeBindings
    );
    expect(unrelatedSkip.status).toBe(200);
    expect(mocks.completeSessionSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      runtimeBindings,
      expect.objectContaining({ status: 'degraded', degradation: 'entries-skipped' })
    );
  });

  it('rejects a manifest missing a required field with a clean 400 before touching R2', async () => {
    const body = {
      chatSessionId: 'chat-1',
      agentSessionId: 'agent-session-1',
      generation: 'generation-1',
      runtime: 'cf-container',
      status: 'available',
      degradation: 'none',
      baseCommit: 'abc123',
      artifactSizes: { homeBytes: 999, wipBytes: 999 },
      manifest: {
        version: 1,
        chatSessionId: 'chat-1',
        workspaceId: 'WS_1',
        agentSessionId: 'agent-session-1',
        acpSessionId: 'acp-session-1',
        agentType: 'openai-codex',
        status: 'available',
        degradation: 'none',
        // `skipped` intentionally omitted — required by SessionSnapshotManifest
        artifacts: {
          home: { sizeBytes: 4, sha256: HOME_SHA256 },
          wip: { sizeBytes: 3, sha256: WIP_SHA256 },
        },
        createdAt: '2026-07-11T00:00:00.000Z',
      },
    };

    const res = await app.request(
      '/api/workspaces/WS_1/session-snapshot/complete',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      runtimeBindings
    );

    expect(res.status).toBe(400);
    expect(r2.head).not.toHaveBeenCalled();
    expect(mocks.completeSessionSnapshot).not.toHaveBeenCalled();
  });

  describe('signed URLs and degraded completions (2026-12-10)', () => {
    const SECRET = 'deadbeefcafef00dsignature';
    const SIGNED_URL =
      'https://acct.r2.cloudflarestorage.com/test-snapshots/chat-1/generation-1/home.tar' +
      `?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=abbbaadf%2F20261209&X-Amz-Signature=${SECRET}`;
    const post = (path: string, body: unknown) =>
      app.request(
        `/api/workspaces/WS_1/session-snapshot/${path}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        runtimeBindings
      );

    function degradedCompletion(manifestExtras: Record<string, unknown> = {}) {
      return {
        chatSessionId: 'chat-1',
        agentSessionId: 'agent-session-1',
        generation: 'generation-1',
        runtime: 'vm',
        status: 'degraded',
        degradation: 'home-skipped',
        baseCommit: BASE_COMMIT,
        manifest: {
          version: 1,
          chatSessionId: 'chat-1',
          workspaceId: 'WS_1',
          agentSessionId: 'agent-session-1',
          acpSessionId: 'acp-session-1',
          agentType: 'claude-code',
          baseCommit: BASE_COMMIT,
          status: 'degraded',
          degradation: 'home-skipped',
          skipped: [
            {
              path: '$HOME',
              reason: `Put "${SIGNED_URL}": net/http: timeout awaiting response headers`,
            },
          ],
          artifacts: { wip: { sizeBytes: 3, sha256: WIP_SHA256 } },
          createdAt: '2026-12-09T20:05:34Z',
          ...manifestExtras,
        },
      };
    }

    beforeEach(() => {
      r2.head.mockImplementation(async (key: string) =>
        key.endsWith('wip.bundle')
          ? { size: 3, checksums: { sha256: checksumBytes(WIP_SHA256) } }
          : null
      );
    });

    it('stores a degraded manifest without the signed URL and records a platform error', async () => {
      const res = await post('complete', degradedCompletion());
      expect(res.status).toBe(200);

      const stored = mocks.completeSessionSnapshot.mock.calls[0]?.[2] as {
        manifest: { skipped: Array<{ reason: string }> };
      };
      const reason = stored.manifest.skipped[0]?.reason ?? '';
      expect(reason).not.toContain(SECRET);
      expect(reason).not.toMatch(/X-Amz-/i);
      expect(reason).toContain('/generation-1/home.tar?[REDACTED]');
      expect(reason).toContain('timeout awaiting response headers');

      expect(mocks.persistError).toHaveBeenCalledTimes(1);
      const [, row] = mocks.persistError.mock.calls[0] as [unknown, Record<string, any>];
      expect(row).toMatchObject({
        source: 'api',
        level: 'error',
        message: 'Session snapshot degraded (home-skipped)',
        workspaceId: 'WS_1',
        nodeId: 'node-1',
        sessionId: 'chat-1',
        userId: 'user-1',
      });
      expect(row.context).toMatchObject({ event: 'session_snapshot.degraded', skippedCount: 1 });
      expect(JSON.stringify(row)).not.toContain(SECRET);
    });

    it('keeps omitted runtime entries and records no error for a complete snapshot', async () => {
      r2.head.mockImplementation(async (key: string) =>
        key.endsWith('home.tar')
          ? { size: 4, checksums: { sha256: checksumBytes(HOME_SHA256) } }
          : { size: 3, checksums: { sha256: checksumBytes(WIP_SHA256) } }
      );
      const omitted = [
        { path: '~/.config/pulse/ce960fee8a1f471facc0c2387d33d865-runtime', kind: 'symlink' },
        { path: '~/agent.sock', kind: 'socket' },
      ];
      const complete = degradedCompletion({
        status: 'available',
        degradation: 'none',
        skipped: [],
        omitted,
        omittedCount: 2,
        artifacts: {
          home: { sizeBytes: 4, sha256: HOME_SHA256 },
          wip: { sizeBytes: 3, sha256: WIP_SHA256 },
        },
      });
      const res = await post('complete', { ...complete, status: 'available', degradation: 'none' });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ status: 'available', degradation: 'none' });
      expect(mocks.completeSessionSnapshot).toHaveBeenCalledWith(
        expect.anything(),
        runtimeBindings,
        expect.objectContaining({
          status: 'available',
          degradation: 'none',
          manifest: expect.objectContaining({ omitted, omittedCount: 2 }),
        })
      );
      expect(mocks.persistError).not.toHaveBeenCalled();
    });

    it('strips signed URLs from capture failures and restore results before storing them', async () => {
      expect(
        (
          await post('failure', {
            chatSessionId: 'chat-1',
            generation: 'generation-1',
            error: `Put "${SIGNED_URL}": EOF`,
          })
        ).status
      ).toBe(204);
      const failure = mocks.recordSessionSnapshotCaptureFailure.mock.calls[0]?.[2] as {
        error: string;
      };
      expect(failure.error).not.toContain(SECRET);
      expect(failure.error).toContain('home.tar?[REDACTED]');
      // An outright capture failure is visible to ops_search_errors too.
      expect(mocks.persistError).toHaveBeenCalledTimes(1);
      const [, failureRow] = mocks.persistError.mock.calls[0] as [unknown, Record<string, any>];
      expect(failureRow).toMatchObject({
        level: 'error',
        message: 'Session snapshot capture failed',
        workspaceId: 'WS_1',
        sessionId: 'chat-1',
      });
      expect(JSON.stringify(failureRow)).not.toContain(SECRET);

      expect(
        (
          await post('restore-result', {
            chatSessionId: 'chat-1',
            status: 'failed',
            message: `Get "${SIGNED_URL}": EOF`,
          })
        ).status
      ).toBe(204);
      const restore = mocks.recordSessionSnapshotRestoreResult.mock.calls[0]?.[2] as {
        message: string;
      };
      expect(restore.message).not.toContain(SECRET);
      expect(restore.message).toContain('home.tar?[REDACTED]');
    });
  });
});
