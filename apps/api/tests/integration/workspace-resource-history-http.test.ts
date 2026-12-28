import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { handleAppError } from '../../src/middleware/app-error-handler';
import type { AuthContext } from '../../src/middleware/auth';
import { projectResourceHistoryRoutes } from '../../src/routes/projects/workspace-resource-history';
import { workspaceResourceHistoryCallbackRoute } from '../../src/routes/projects/workspace-resource-history-callback';
import { verifyCallbackToken } from '../../src/services/jwt';
import { createAdminSettingsEnv } from '../helpers/admin-settings-env';
import { base64, gzipJson, sha256Hex } from '../helpers/resource-history';
import { createSchemaTables } from '../helpers/sqlite-d1';

vi.mock('../../src/services/jwt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jwt')>()),
  verifyCallbackToken: vi.fn(),
}));

function authContext(): AuthContext {
  return {
    user: {
      id: 'member-1',
      email: 'member-1@example.test',
      name: 'Resource history owner',
      avatarUrl: null,
      role: 'user',
      status: 'active',
    },
    session: {
      id: 'browser-session-1',
      token: 'browser-token',
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    },
  };
}

function makeR2() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    binding: {
      put: async (key: string, value: Uint8Array) => {
        objects.set(key, value);
        return null;
      },
      delete: async (key: string) => objects.delete(key),
      get: async (key: string) => {
        const value = objects.get(key);
        if (!value) return null;
        return {
          arrayBuffer: async () =>
            value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
          body: new Blob([value]).stream(),
        };
      },
    } as unknown as R2Bucket,
  };
}

describe('workspace resource history HTTP vertical slice', () => {
  let sqlite: Database.Database;
  let env: Env;
  let app: Hono<{ Bindings: Env }>;
  let r2: ReturnType<typeof makeR2>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(verifyCallbackToken).mockResolvedValue({
      workspace: 'node-1',
      type: 'callback',
      scope: 'node',
    });

    const base = createAdminSettingsEnv();
    sqlite = base.sqlite;
    createSchemaTables(sqlite, [
      schema.projects,
      schema.projectMembers,
      schema.workspaces,
      schema.nodes,
      schema.tasks,
      schema.agentSessions,
      schema.agentProfiles,
      schema.skills,
      schema.workspaceResourceSummaries,
      schema.workspaceResourceChunks,
    ]);
    sqlite
      .prepare(`INSERT INTO projects (id, user_id, name) VALUES ('proj-1', 'member-1', 'Project')`)
      .run();
    sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, status)
         VALUES ('proj-1', 'member-1', 'owner', 'active')`
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO workspaces (id, project_id, node_id, chat_session_id)
         VALUES ('ws-1', 'proj-1', 'node-1', 'session-1')`
      )
      .run();

    r2 = makeR2();
    env = {
      ...base.env,
      PROJECT_DATA_ARCHIVE_R2: r2.binding,
    } as unknown as Env;
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('auth', authContext());
      await next();
    });
    app.onError(handleAppError);
    app.route('/api/projects', workspaceResourceHistoryCallbackRoute);
    app.route('/api/projects', projectResourceHistoryRoutes);
  });

  afterEach(() => sqlite.close());

  it('refuses another project before loading any audit data', async () => {
    sqlite
      .prepare("INSERT INTO projects (id,user_id,name) VALUES ('other','someone','Other')")
      .run();
    const response = await app.request('/api/projects/other/network-audit', {}, env);
    expect(response.status).toBe(404);
  });

  it('records an audit-only final flush by default once across retries and excludes it from archived history', async () => {
    sqlite.prepare("INSERT INTO nodes (id,status) VALUES ('node-1','running')").run();
    sqlite.prepare("UPDATE workspaces SET status='stopping' WHERE id='ws-1'").run();
    const kv = new Map<string, string>();
    env.KV = {
      put: async (key: string, value: string) => kv.set(key, value),
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...kv.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
      get: async (keys: string[]) => new Map(keys.map((key) => [key, kv.get(key)])),
    } as unknown as KVNamespace;
    const now = Date.now();
    const row = {
      host: 'example.com',
      port: 443,
      connections: 1,
      sentBytes: 2,
      receivedBytes: 3,
      firstSeen: now - 50,
      lastSeen: now,
    };
    sqlite
      .prepare(
        "INSERT INTO tasks (id,workspace_id,project_id,chat_session_id) VALUES ('t1','ws-1','proj-1','older')"
      )
      .run();
    const body = {
      workspaceId: 'ws-1',
      nodeId: 'node-1',
      chunkSequence: 0,
      startedAt: now - 1_000,
      endedAt: now,
      networkAudit: {
        truncated: false,
        rows: [
          { ...row, sessionId: 'session-1' },
          { ...row, host: 'my_service', sessionId: 'older' },
          { ...row, host: 'private', sessionId: 'foreign' },
        ],
      },
    };
    const upload = (changes = {}, project = 'proj-1') =>
      app.request(
        `/api/projects/${project}/workspace-network-audit`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, ...changes }),
        },
        env
      );
    expect((await upload({}, 'other')).status).toBe(404);
    expect((await upload({ nodeId: 'wrong' })).status).toBe(403);
    sqlite.prepare("UPDATE workspaces SET node_id='another'").run();
    expect((await upload()).status).toBe(403);
    sqlite.prepare("UPDATE workspaces SET node_id='node-1'").run();
    expect((await upload({ networkAudit: {} })).status).toBe(400);
    expect((await upload({ endedAt: now + 120_000 })).status).toBe(503);
    expect((await upload({ startedAt: 1, endedAt: 2 })).status).toBe(410);
    const put = env.KV.put;
    env.KV.put = async () => {
      throw new Error('unavailable');
    };
    expect((await upload()).status).toBe(500);
    env.KV.put = put;
    expect(kv.size).toBe(0);
    expect((await upload()).status).toBe(200);
    expect((await upload()).status).toBe(200);
    expect(r2.objects.size).toBe(0);
    expect(kv.size).toBe(1);
    expect([...kv.values()][0]).not.toContain('foreign');
    const lookup = await app.request('/api/projects/proj-1/network-audit?filter=SERVICE', {}, env);
    expect(((await lookup.json()) as { rows: unknown[] }).rows).toEqual([
      { ...row, host: 'my_service', sessionIds: ['older'] },
    ]);
    const audit = await app.request('/api/projects/proj-1/network-audit', {}, env);
    expect(audit.status).toBe(200);
    expect(audit.headers.get('Cache-Control')).toContain('no-store');
    expect(await audit.json()).toMatchObject({
      truncated: true,
      rows: [
        { ...row, sessionIds: ['session-1'] },
        { ...row, host: 'my_service', sessionIds: ['older'] },
        { ...row, host: 'private', sessionIds: [] },
      ],
    });
  });

  it('carries working set and measured network intervals through the callback, timeline and detail', async () => {
    const payload = {
      samples: [
        { t: 1_000, memoryBytes: 1024, memoryWorkingSetBytes: 512 },
        {
          t: 1_500,
          memoryBytes: 4096,
          memoryWorkingSetBytes: 1024,
          networkReceivedBytes: 5,
          networkSentBytes: 0,
        },
        {
          t: 2_000,
          memoryBytes: 2048,
          memoryWorkingSetBytes: 768,
          networkReceivedBytes: 11,
          networkSentBytes: 8,
        },
      ],
      toolSpans: [],
      gaps: [],
    };
    const compressed = await gzipJson(payload);
    const body = {
      workspaceId: 'ws-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      taskId: null,
      sourceVersion: 1,
      chunkSequence: 0,
      startedAt: 1_000,
      endedAt: 2_000,
      sampleCount: 3,
      gapCount: 0,
      toolSpanCount: 0,
      compressedBase64: base64(compressed),
      compressedBytes: compressed.byteLength,
      uncompressedBytes: JSON.stringify(payload).length,
      sha256: await sha256Hex(compressed),
      completeness: { status: 'complete' },
      summary: {
        memoryMeanBytes: 2389,
        memoryPeakBytes: 4096,
        memoryKernelPeakBytes: 8192,
        memoryWorkingSetMeanBytes: 768,
        memoryWorkingSetPeakBytes: 1024,
        memoryWorkingSetSampleCount: 3,
      },
    };

    const upload = await app.fetch(
      new Request('https://api.test/api/projects/proj-1/workspace-resource-history', {
        method: 'POST',
        headers: { Authorization: 'Bearer callback-token', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env
    );
    expect(upload.status).toBe(200);
    const uploaded = (await upload.json()) as { chunkId: string };
    expect(r2.objects.size).toBe(1);

    const read = await app.fetch(
      new Request(
        `https://api.test/api/projects/proj-1/sessions/session-1/resource-history?chunkId=${encodeURIComponent(uploaded.chunkId)}`
      ),
      env
    );
    expect(read.status).toBe(200);
    const history = (await read.json()) as {
      summary: Record<string, unknown>;
      detail: { samples: Array<Record<string, unknown>> };
    };
    expect(history.summary).toMatchObject({
      networkReceivedBytes: 16,
      networkSentBytes: 8,
      networkSampleCount: 2,
      memoryPeakBytes: 4096,
      memoryKernelPeakBytes: 8192,
      memoryWorkingSetMeanBytes: 768,
      memoryWorkingSetPeakBytes: 1024,
    });
    expect(history.detail.samples.map((sample) => sample.memoryBytes)).toEqual([1024, 4096, 2048]);
    expect(history.detail.samples.map((sample) => sample.networkSentBytes)).toEqual([
      undefined,
      0,
      8,
    ]);
    expect(history).toMatchObject({ networkCoverage: expect.stringContaining('workspace') });
    const timeline = await app.request(
      '/api/projects/proj-1/sessions/session-1/resource-timeline',
      {},
      env
    );
    expect(timeline.status).toBe(200);
    expect(await timeline.json()).toMatchObject({
      chunks: [
        {
          summary: { networkReceivedBytes: 16, networkSentBytes: 8, networkSampleCount: 2 },
          rollup: { networkReceivedBytes: [16], networkSentBytes: [8], networkSampleCount: [2] },
        },
      ],
    });
    expect(history.detail.samples.map((sample) => sample.memoryWorkingSetBytes)).toEqual([
      512, 1024, 768,
    ]);
  });
});
