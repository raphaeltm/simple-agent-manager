import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import type { AuthContext } from '../../../src/middleware/auth';
import { AppError } from '../../../src/middleware/error';
import { crudRoutes } from '../../../src/routes/projects/crud';
import { purgeKeptSaves } from '../../../src/services/session-kept-saves';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const mocks = vi.hoisted(() => ({
  log: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../../../src/lib/logger', () => ({
  log: mocks.log,
  createModuleLogger: () => mocks.log,
}));

const OWNER_A = 'user-a';
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

describe('DELETE /api/projects/:id library cleanup — real SQL vertical slice', () => {
  let sqlite: Database.Database;
  let objects: Set<string>;
  let deletedObjects: string[];
  let waitUntilPromises: Promise<unknown>[];
  let env: Env;
  let app: Hono<{ Bindings: Env }>;

  function authContext(): AuthContext {
    return {
      user: {
        id: OWNER_A,
        email: 'owner-a@example.test',
        name: 'Project A owner',
        avatarUrl: null,
        role: 'user',
        status: 'active',
      },
      session: {
        id: 'session-owner-a',
        expiresAt: new Date('2026-08-10T00:00:00.000Z'),
      },
    };
  }

  function addProject(projectId: string, userId: string): void {
    sqlite
      .prepare(
        `INSERT INTO projects (id, user_id, name, repo_provider)
         VALUES (?, ?, ?, 'github')`
      )
      .run(projectId, userId, `Project ${projectId}`);
    sqlite
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, status)
         VALUES (?, ?, 'owner', 'active')`
      )
      .run(projectId, userId);
  }

  function addFile(projectId: string, fileId: string): void {
    sqlite
      .prepare('INSERT INTO project_files (id, project_id, r2_key) VALUES (?, ?, ?)')
      .run(fileId, projectId, `library/${projectId}/${fileId}`);
    sqlite
      .prepare('INSERT INTO project_file_tags (file_id, tag) VALUES (?, ?)')
      .run(fileId, `tag-${fileId}`);
  }

  function ids(table: 'projects' | 'project_files' | 'project_file_tags', column = 'id'): string[] {
    return sqlite
      .prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`)
      .all()
      .map((row) => (row as { id: string }).id);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    objects = new Set([
      'library/project-a/a-file-1',
      'library/project-a/a-file-2',
      'library/project-b/b-file-1',
      // Files people sent in each project's chats.
      'chat-attachments/project-a/chat-1/upload-1',
      'chat-attachments/project-b/chat-1/upload-1',
      'devcontainer-cache/project-a/hash/amd64.tar',
      'devcontainer-cache/project-b/hash/amd64.tar',
    ]);
    deletedObjects = [];
    waitUntilPromises = [];

    env = {
      DATABASE: createSqliteD1(sqlite),
      R2: {
        list: vi.fn(async ({ prefix }: { prefix: string }) => ({
          objects: [...objects].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
          truncated: false,
        })),
        delete: vi.fn(async (keys: string[]) => {
          for (const key of keys) {
            objects.delete(key);
            deletedObjects.push(key);
          }
        }),
      } as unknown as R2Bucket,
    } as Env;

    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('auth', authContext());
      await next();
    });
    app.onError((err, c) =>
      err instanceof AppError
        ? c.json(err.toJSON(), err.statusCode as never)
        : c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500)
    );
    app.route('/api/projects', crudRoutes);
  });

  afterEach(() => sqlite.close());

  it('rejects a reserved builder before deleting project records or R2 objects', async () => {
    addProject(PROJECT_A, OWNER_A);
    addFile(PROJECT_A, 'a-file-1');
    sqlite.exec(`INSERT INTO deployment_publish_jobs
      (id,project_id,executor,context_shadow,executor_instance_id,status)
      VALUES ('job','project-a','cloudflare',0,'job','succeeded')`);
    const response = await app.request(`/api/projects/${PROJECT_A}`, { method: 'DELETE' }, env);
    expect(response.status).toBe(409);
    expect(ids('projects')).toContain(PROJECT_A);
    expect(ids('project_files')).toContain('a-file-1');
    expect(deletedObjects).toEqual([]);
  });

  it('records the GCP pool a deleted project credential names before the cascade', async () => {
    addProject(PROJECT_A, OWNER_A);
    const key = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
    (env as { ENCRYPTION_KEY?: string }).ENCRYPTION_KEY = key;
    const { encrypt } = await import('../../../src/services/encryption');
    const sealed = await encrypt(
      JSON.stringify({
        version: 1,
        provider: 'gcp',
        authType: 'workload-identity',
        gcpProjectId: 'gcp-a',
        gcpProjectNumber: '111111111111',
        serviceAccountEmail: 'sam@gcp-a.iam.gserviceaccount.com',
        wifPoolId: 'sam-pool',
        wifProviderId: 'sam-provider',
        defaultZone: 'us-central1-a',
      }),
      key
    );
    sqlite
      .prepare(
        `INSERT INTO credentials (id, user_id, project_id, provider, credential_type, credential_kind,
           is_active, encrypted_token, iv, created_at, updated_at)
         VALUES ('cred-project-a', ?, ?, 'gcp', 'cloud-provider', 'api-key', 1, ?, ?, 'now', 'now')`
      )
      .run(OWNER_A, PROJECT_A, sealed.ciphertext, sealed.iv);

    const response = await app.fetch(
      new Request(`https://api.test/api/projects/${PROJECT_A}`, { method: 'DELETE' }),
      env,
      { waitUntil: () => undefined, passThroughOnException: vi.fn() } as unknown as ExecutionContext
    );

    expect(response.status).toBe(200);
    // Google may still trust this pool after the row is gone, so it stays claimed by its owner.
    expect(sqlite.prepare('SELECT pool_key, owner_user_id FROM gcp_wif_pool_claims').all()).toEqual(
      [{ pool_key: '111111111111/sam-pool', owner_user_id: OWNER_A }]
    );
  });

  it('deletes project A rows and R2 keys through the route while project B is untouched', async () => {
    addProject(PROJECT_A, OWNER_A);
    addProject(PROJECT_B, 'user-b');
    addFile(PROJECT_A, 'a-file-1');
    addFile(PROJECT_A, 'a-file-2');
    addFile(PROJECT_B, 'b-file-1');

    const executionContext = {
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const response = await app.fetch(
      new Request(`https://api.test/api/projects/${PROJECT_A}`, { method: 'DELETE' }),
      env,
      executionContext
    );
    await Promise.all(waitUntilPromises);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });

    // Owner-path control: the authorized project's route really deletes its project,
    // file/tag rows, and objects, so the tenant-isolation assertions are discriminating.
    expect(ids('projects')).toEqual([PROJECT_B]);
    expect(ids('project_files')).toEqual(['b-file-1']);
    expect(ids('project_file_tags', 'file_id')).toEqual(['b-file-1']);
    expect([...deletedObjects].sort()).toEqual([
      'chat-attachments/project-a/chat-1/upload-1',
      'devcontainer-cache/project-a/hash/amd64.tar',
      'library/project-a/a-file-1',
      'library/project-a/a-file-2',
    ]);

    // Attack case: the same request cannot remove another project's rows or object.
    expect([...objects]).toEqual([
      'library/project-b/b-file-1',
      'chat-attachments/project-b/chat-1/upload-1',
      'devcontainer-cache/project-b/hash/amd64.tar',
    ]);
    expect(env.R2.list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: 'library/project-a/' })
    );
  });

  it('hands the saves this project kept after failed restores to the snapshot purge', async () => {
    addProject(PROJECT_A, OWNER_A);
    addProject(PROJECT_B, OWNER_A);
    for (const project of [PROJECT_A, PROJECT_B]) {
      sqlite
        .prepare(
          `INSERT INTO session_snapshot_kept_saves
             (id, chat_session_id, snapshot_generation, project_id, user_id, home_r2_key,
              total_bytes, created_at, expires_at)
           VALUES (?, ?, 'gen-1', ?, ?, ?, 1, '2026-08-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`
        )
        .run(`save-${project}`, `chat-${project}`, project, OWNER_A, `kept/${project}/home.tar`);
      objects.add(`kept/${project}/home.tar`);
    }
    const response = await app.fetch(
      new Request(`https://api.test/api/projects/${PROJECT_A}`, { method: 'DELETE' }),
      env,
      { waitUntil: () => undefined, passThroughOnException: vi.fn() } as unknown as ExecutionContext
    );
    expect(response.status).toBe(200);
    await purgeKeptSaves(env, new Date('2026-08-02T00:00:00.000Z'), 10);
    expect(sqlite.prepare('SELECT id FROM session_snapshot_kept_saves').all()).toEqual([
      { id: `save-${PROJECT_B}` },
    ]);
    expect([...objects].filter((key) => key.startsWith('kept/'))).toEqual([
      `kept/${PROJECT_B}/home.tar`,
    ]);
  });

  it('returns after registering waitUntil without waiting for R2 cleanup', async () => {
    addProject(PROJECT_A, OWNER_A);
    // One listing per kept prefix: the Library's and the chats' sent files.
    const resolveLists: Array<(value: R2Objects) => void> = [];
    env.R2.list = vi.fn(
      () =>
        new Promise<R2Objects>((resolve) => {
          resolveLists.push(resolve);
        })
    );
    const executionContext = {
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const responsePromise = app.fetch(
      new Request(`https://api.test/api/projects/${PROJECT_A}`, { method: 'DELETE' }),
      env,
      executionContext
    );
    const outcome = await Promise.race([
      responsePromise.then(() => 'response'),
      new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 250)),
    ]);

    expect(outcome).toBe('response');
    expect(waitUntilPromises).toHaveLength(1);
    expect(resolveLists).toHaveLength(3);
    for (const resolve of resolveLists) resolve({ objects: [], truncated: false } as R2Objects);
    await Promise.all(waitUntilPromises);
    expect((await responsePromise).status).toBe(200);
  });

  it('logs structured project context when background R2 cleanup fails', async () => {
    addProject(PROJECT_A, OWNER_A);
    env.R2.list = vi.fn().mockRejectedValue(new Error('R2 unavailable'));
    const executionContext = {
      waitUntil: (promise: Promise<unknown>) => waitUntilPromises.push(promise),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;

    const response = await app.fetch(
      new Request(`https://api.test/api/projects/${PROJECT_A}`, { method: 'DELETE' }),
      env,
      executionContext
    );
    await Promise.all(waitUntilPromises);

    expect(response.status).toBe(200);
    expect(mocks.log.warn).toHaveBeenCalledWith('project_delete.library_cleanup_failed', {
      projectId: PROJECT_A,
      prefix: 'library/project-a/',
      error: 'R2 unavailable',
    });
  });
});
