import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../../../../tests/fixtures/devcontainer-cache-contract-v1.json';
import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { devcontainerCacheCallbackRoute } from '../../../src/routes/devcontainer-cache-callback';
import { nodesRoutes } from '../../../src/routes/nodes';
import { signCallbackToken, signNodeCallbackToken } from '../../../src/services/jwt';
import * as r2Client from '../../../src/services/r2-s3-client';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const MB = 1024 * 1024;

let keys: { privateKey: string; publicKey: string };
let sqlite: Database.Database;
let stored: Map<string, { size: number; httpEtag: string }>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  keys = {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [
    schema.nodes,
    schema.workspaces,
    schema.platformSettings,
    schema.projectMembers,
  ]);
  for (const projectId of ['project-a', 'project-b']) addMember(projectId, 'user-1');
  stored = new Map();
});

afterEach(() => {
  sqlite.close();
  vi.restoreAllMocks();
});

function env(overrides: Partial<Env> = {}): Env {
  return {
    DATABASE: createSqliteD1(sqlite),
    BASE_DOMAIN: 'sam.example',
    JWT_PRIVATE_KEY: keys.privateKey,
    JWT_PUBLIC_KEY: keys.publicKey,
    DEVCONTAINER_CACHE_ENABLED: 'true',
    CF_ACCOUNT_ID: 'account-1',
    R2_ACCESS_KEY_ID: 'r2-key',
    R2_SECRET_ACCESS_KEY: 'r2-secret-value',
    R2_BUCKET_NAME: 'sam-assets',
    R2: { head: async (key: string) => stored.get(key) ?? null },
    ...overrides,
  } as unknown as Env;
}

function addNode(
  id: string,
  columns: { userId?: string; status?: string; nodeClass?: string; runtime?: string } = {}
) {
  sqlite
    .prepare('INSERT INTO nodes (id, user_id, status, node_class, runtime) VALUES (?, ?, ?, ?, ?)')
    .run(
      id,
      columns.userId ?? 'user-1',
      columns.status ?? 'running',
      columns.nodeClass ?? 'managed',
      columns.runtime ?? 'vm'
    );
}

function addMember(projectId: string, userId: string, role = 'admin') {
  sqlite
    .prepare(
      `INSERT INTO project_members (project_id, user_id, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 'now', 'now')`
    )
    .run(projectId, userId, role);
}

function addWorkspace(
  id: string,
  columns: {
    nodeId?: string;
    userId?: string;
    projectId?: string | null;
    repository?: string;
    config?: string | null;
    status?: string;
  } = {}
) {
  sqlite
    .prepare(
      `INSERT INTO workspaces (id, node_id, user_id, project_id, repository, devcontainer_config_name, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      columns.nodeId ?? 'node-1',
      columns.userId ?? 'user-1',
      columns.projectId === undefined ? 'project-a' : columns.projectId,
      columns.repository ?? 'acme/app',
      columns.config ?? null,
      columns.status ?? 'creating'
    );
}

/** The production order: this route, then the session-auth node routes. */
function app() {
  const combined = new Hono<{ Bindings: Env }>();
  combined.onError(handleAppError);
  combined.route('/api/nodes', devcontainerCacheCallbackRoute);
  combined.route('/api/nodes', nodesRoutes);
  return combined;
}

async function request(
  action: 'download-url' | 'upload-url',
  body: unknown,
  options: {
    nodeId?: string;
    workspaceId?: string;
    token?: string;
    env?: Env;
  } = {}
): Promise<Response> {
  const bindings = options.env ?? env();
  const nodeId = options.nodeId ?? 'node-1';
  const token =
    options.token ?? (await signNodeCallbackToken(nodeId, bindings, { callbackGeneration: null }));
  return app().request(
    `/api/nodes/${nodeId}/workspaces/${options.workspaceId ?? 'ws-a'}/devcontainer-cache/${action}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    bindings
  );
}

const upload = (sizeBytes = 42) => ({ architecture: 'amd64', sizeBytes });

async function uploadUrl(options: Parameters<typeof request>[2] = {}, body: unknown = upload()) {
  const response = await request('upload-url', body, options);
  const json = (await response.json()) as { uploadUrl: string };
  expect(response.status, JSON.stringify(json)).toBe(200);
  return new URL(json.uploadUrl);
}

/** The bucket key a presigned URL addresses. */
function objectKey(url: URL): string {
  return decodeURIComponent(url.pathname).replace(/^\/(sam-assets\/)?/, '');
}

describe('devcontainer cache links', () => {
  it('gives a node one short-lived upload link of an exact size, then a download link to it', async () => {
    addNode('node-1');
    addWorkspace('ws-a');

    const empty = await request('download-url', { architecture: 'amd64' });
    expect(await empty.json()).toEqual({ enabled: true, download: null });

    const put = await uploadUrl({}, upload(1234));
    expect(put.host).toContain('r2.cloudflarestorage.com');
    expect(put.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('content-length');
    expect(Number(put.searchParams.get('X-Amz-Expires'))).toBe(15 * 60);
    expect(objectKey(put)).toMatch(/^devcontainer-cache\/project-a\/[0-9a-f]{64}\/amd64\.tar$/);

    stored.set(objectKey(put), { size: 1234, httpEtag: '"etag-1"' });
    const found = (await (await request('download-url', { architecture: 'amd64' })).json()) as {
      download: { url: string; etag: string; sizeBytes: number };
    };
    expect(found.download).toMatchObject({ etag: '"etag-1"', sizeBytes: 1234 });
    expect(objectKey(new URL(found.download.url))).toBe(objectKey(put));
    expect(found.download.url).toContain('x-id=GetObject');
  });

  it('never lets one project reach another project’s object', async () => {
    addNode('node-1');
    addNode('node-2');
    // The attacker's project uses the same repository and config, from its own node.
    addWorkspace('ws-a', { projectId: 'project-a', nodeId: 'node-1' });
    addWorkspace('ws-b', { projectId: 'project-b', nodeId: 'node-2' });

    const owner = await uploadUrl({ nodeId: 'node-1', workspaceId: 'ws-a' });
    stored.set(objectKey(owner), { size: 42, httpEtag: '"owner"' });

    // Owner control: the same workspace, and another workspace of the project, find the object.
    addWorkspace('ws-a2', { projectId: 'project-a', nodeId: 'node-1' });
    for (const workspaceId of ['ws-a', 'ws-a2']) {
      const mine = await request('download-url', { architecture: 'amd64' }, { workspaceId });
      expect(await mine.json()).toMatchObject({ download: { etag: '"owner"' } });
    }

    const theirs = await uploadUrl({ nodeId: 'node-2', workspaceId: 'ws-b' });
    expect(objectKey(theirs)).toMatch(/^devcontainer-cache\/project-b\//);
    const read = await request(
      'download-url',
      { architecture: 'amd64' },
      { nodeId: 'node-2', workspaceId: 'ws-b' }
    );
    expect(await read.json()).toEqual({ enabled: true, download: null });

    // Naming the other project's workspace, or adding a key to the body, changes nothing.
    const foreign = await request('upload-url', upload(), {
      nodeId: 'node-2',
      workspaceId: 'ws-a',
    });
    expect(foreign.status).toBe(404);
    const missing = await request('upload-url', upload(), {
      nodeId: 'node-2',
      workspaceId: 'ws-none',
    });
    expect(await foreign.json()).toEqual(await missing.json());
    const smuggled = await uploadUrl(
      { nodeId: 'node-2', workspaceId: 'ws-b' },
      { ...upload(), key: objectKey(owner), projectId: 'project-a', repository: '../project-a' }
    );
    expect(objectKey(smuggled)).toBe(objectKey(theirs));
  });

  it('never lets one member of a project supply the image another member starts from', async () => {
    addNode('node-1');
    addNode('node-2', { userId: 'user-2' });
    addWorkspace('ws-a', { nodeId: 'node-1', userId: 'user-1' });
    addWorkspace('ws-a2', { nodeId: 'node-1', userId: 'user-1' });
    addMember('project-a', 'user-2');
    addWorkspace('ws-other', { nodeId: 'node-2', userId: 'user-2' });

    const mine = objectKey(await uploadUrl({ workspaceId: 'ws-a' }));
    expect(objectKey(await uploadUrl({ workspaceId: 'ws-a2' }))).toBe(mine);
    const theirs = await uploadUrl({ nodeId: 'node-2', workspaceId: 'ws-other' });
    expect(objectKey(theirs)).not.toBe(mine);
  });

  it('refuses a workspace whose owner is not the node’s owner', async () => {
    addNode('node-1', { userId: 'user-1' });
    addMember('project-a', 'user-2');
    addWorkspace('ws-mixed', { userId: 'user-2' });
    addWorkspace('ws-a', { userId: 'user-1' });
    for (const action of ['download-url', 'upload-url'] as const) {
      const refused = await request(action, upload(), { workspaceId: 'ws-mixed' });
      expect(refused.status).toBe(404);
    }
    await uploadUrl({ workspaceId: 'ws-a' });
  });

  it('keeps repositories, configs and CPU types apart', async () => {
    addNode('node-1');
    addWorkspace('ws-a', { repository: 'acme/app' });
    addWorkspace('ws-repo', { repository: 'acme/other' });
    addWorkspace('ws-config', { repository: 'acme/app', config: 'gpu' });
    addWorkspace('ws-tricky', { repository: 'acme/appgpu' });

    const keys = new Set<string>();
    for (const workspaceId of ['ws-a', 'ws-repo', 'ws-config', 'ws-tricky']) {
      for (const architecture of ['amd64', 'arm64']) {
        keys.add(objectKey(await uploadUrl({ workspaceId }, { architecture, sizeBytes: 1 })));
      }
    }
    expect(keys.size).toBe(8);
  });

  it('refuses the workspace token, which processes inside the devcontainer can read', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    const token = await signCallbackToken('ws-a', env(), { callbackGeneration: null });
    for (const action of ['download-url', 'upload-url'] as const) {
      expect((await request(action, upload(), { token })).status).toBe(403);
    }
    // Another node's token does not work either.
    const other = await signNodeCallbackToken('node-2', env(), { callbackGeneration: null });
    expect((await request('upload-url', upload(), { token: other })).status).toBe(401);
    expect((await request('upload-url', upload(), { token: 'not-a-token' })).status).toBe(401);
  });

  it.each([
    ['stopped workspace', { status: 'stopped' }, {}, 410],
    ['sleeping workspace', { status: 'sleeping' }, {}, 410],
    ['deleted workspace', { status: 'deleted' }, {}, 410],
    ['deleted node', {}, { status: 'deleted' }, 410],
    ['person’s own machine', {}, { nodeClass: 'user-owned' }, 403],
    ['Instant container', {}, { runtime: 'cf-container' }, 403],
    ['workspace without a project', { projectId: null }, {}, 403],
  ])('refuses a %s', async (_name, workspace, node, status) => {
    addNode('node-1', node);
    addWorkspace('ws-a', workspace);
    for (const action of ['download-url', 'upload-url'] as const) {
      expect((await request(action, upload())).status).toBe(status);
    }
  });

  // The image is stored in the background, usually after the workspace has started.
  it.each(['creating', 'running', 'recovery'])('serves a %s workspace', async (status) => {
    addNode('node-1');
    addWorkspace('ws-a', { status });
    for (const action of ['download-url', 'upload-url'] as const) {
      expect((await request(action, upload())).status).toBe(200);
    }
  });

  it('answers the VM agent in the shape its tests expect (rule 23)', async () => {
    addNode('node-1');
    addWorkspace('ws-1');
    const token = await signNodeCallbackToken('node-1', env(), { callbackGeneration: null });
    const send = async (path: string, body: unknown, bindings = env()) => {
      const response = await app().request(
        path,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        bindings
      );
      // Links differ on every call, so only their place is compared.
      return JSON.parse((await response.text()).replace(/"https:[^"]+"/g, '"<link>"'));
    };
    const { downloadPath, downloadRequest, uploadPath, uploadRequest } = contract;

    expect(await send(downloadPath, downloadRequest)).toEqual(contract.downloadEmpty);
    expect(await send(uploadPath, uploadRequest)).toEqual(contract.upload);
    const key = objectKey(await uploadUrl({ workspaceId: 'ws-1' }));
    stored.set(key, { size: 1234, httpEtag: '"etag-1"' });
    expect(await send(downloadPath, downloadRequest)).toEqual(contract.downloadFound);

    const off = env({ DEVCONTAINER_CACHE_ENABLED: 'false' });
    expect(await send(downloadPath, downloadRequest, off)).toEqual(contract.off);
    expect(await send(uploadPath, uploadRequest, off)).toEqual(contract.off);
  });

  it('stops when the workspace’s owner leaves the project or may only read it', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    await uploadUrl(); // Control: a current member.
    for (const change of ["role = 'viewer'", "role = 'admin', status = 'removed'"]) {
      sqlite.prepare(`UPDATE project_members SET ${change} WHERE user_id = 'user-1'`).run();
      for (const action of ['download-url', 'upload-url'] as const) {
        expect((await request(action, upload())).status).toBe(403);
      }
    }
  });

  it.each([
    ['unknown architecture', { architecture: '../x', sizeBytes: 1 }],
    ['zero bytes', { architecture: 'amd64', sizeBytes: 0 }],
    ['fractional bytes', { architecture: 'amd64', sizeBytes: 1.5 }],
    ['no size', { architecture: 'amd64' }],
    ['more than the limit', { architecture: 'amd64', sizeBytes: 4096 * MB + 1 }],
  ])('rejects an upload with %s', async (_name, body) => {
    addNode('node-1');
    addWorkspace('ws-a');
    expect((await request('upload-url', body)).status).toBe(400);
  });

  it('accepts an upload of exactly the limit, and ignores a stored object above it', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    const put = await uploadUrl({}, upload(4096 * MB));
    stored.set(objectKey(put), { size: 4096 * MB + 1, httpEtag: '"big"' });
    const response = await request('download-url', { architecture: 'amd64' });
    expect(await response.json()).toEqual({ enabled: true, download: null });
  });

  it.each([
    ['the cache is turned off', { DEVCONTAINER_CACHE_ENABLED: 'false' }],
    ['the setting is absent', { DEVCONTAINER_CACHE_ENABLED: undefined }],
    [
      'nothing can sign links',
      { R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined, R2_BUCKET_NAME: undefined },
    ],
  ])('answers "disabled" when %s', async (_name, overrides) => {
    addNode('node-1');
    addWorkspace('ws-a');
    const bindings = env(overrides as Partial<Env>);
    for (const action of ['download-url', 'upload-url'] as const) {
      const response = await request(action, upload(), { env: bindings });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ enabled: false });
    }
  });

  it('refuses links that would carry the image through SAM', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    vi.spyOn(r2Client, 'resolveR2ObjectUrlSigner').mockReturnValue({
      kind: 'box',
      getUrl: async () => 'https://box.example/get',
      putUrl: async () => 'https://box.example/put',
    } as unknown as ReturnType<typeof r2Client.resolveR2ObjectUrlSigner>);
    expect(await (await request('upload-url', upload())).json()).toEqual({ enabled: false });
  });

  it('applies the admin settings: size limit, link lifetime and the off switch', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    // Each request gets its own database binding, so no earlier read is cached.
    const set = (name: string, value: boolean | number) =>
      sqlite
        .prepare('INSERT INTO platform_settings(key,value,updated_at) VALUES (?,?,?)')
        .run(name, JSON.stringify(value), 'now');
    set('devcontainerCache.maxArchiveMb', 1);
    set('devcontainerCache.urlMinutes', 5);
    expect((await request('upload-url', upload(MB + 1))).status).toBe(400);
    const put = await uploadUrl({}, upload(MB));
    expect(Number(put.searchParams.get('X-Amz-Expires'))).toBe(5 * 60);

    // The setting wins over DEVCONTAINER_CACHE_ENABLED=true from the deploy.
    set('devcontainerCache.enabled', false);
    for (const action of ['download-url', 'upload-url'] as const) {
      expect(await (await request(action, upload(MB))).json()).toEqual({ enabled: false });
    }
  });

  it('never logs a link', async () => {
    addNode('node-1');
    addWorkspace('ws-a');
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    const put = await uploadUrl();
    stored.set(objectKey(put), { size: 42, httpEtag: '"e"' });
    await request('download-url', { architecture: 'amd64' });

    expect(lines.join('\n')).toContain('devcontainer_cache.upload_requested');
    expect(lines.join('\n')).not.toMatch(/X-Amz|cloudflarestorage|r2-secret-value/);
  });
});
