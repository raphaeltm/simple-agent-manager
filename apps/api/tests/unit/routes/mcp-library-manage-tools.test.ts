/**
 * `delete_library_file`, `delete_library_files` and `update_library_file` through the real
 * `/mcp` route on a real SQL engine: every project-scoping predicate is evaluated by SQLite,
 * and every cross-project attack has an owner-path control beside it (rules 11, 28).
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { __resetAdminSettingsCacheForTest } from '../../../src/services/admin-settings-resolution';
import {
  callMcpTool,
  createJsonKv,
  createMcpApp,
  seedActiveMcpWorkspace,
  storeMcpToken,
  toolResult,
} from '../../helpers/mcp-route';
import {
  createAllSchemaTables,
  createSqliteD1,
  createSqliteD1WithBindLimit,
} from '../../helpers/sqlite-d1';

vi.mock('../../../src/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/logger')>();
  return { ...actual, log: { ...actual.log, info: vi.fn(actual.log.info) } };
});
const { log } = await import('../../../src/lib/logger');

const OWN = 'proj-own';
const OTHER = 'proj-other';
const USER = 'user-1';
const TOKEN = 'token-own';

/** An R2 stand-in that records which keys exist, so a test can prove an object survived. */
function createR2() {
  const objects = new Set<string>();
  const state = { deleteCalls: 0, failOnCall: 0 };
  const bucket = {
    delete: async (keys: string | string[]) => {
      state.deleteCalls += 1;
      if (state.deleteCalls === state.failOnCall) throw new Error('R2 unavailable');
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  } as unknown as R2Bucket;
  return { bucket, objects, state };
}

interface FileSeed {
  id: string;
  projectId?: string;
  directory?: string;
  filename?: string;
  sizeBytes?: number;
  uploadSource?: 'user' | 'agent';
  createdAt?: string;
  tags?: string[];
  description?: string | null;
}

async function fixture(options: { role?: string; bindLimit?: number } = {}) {
  const sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  const r2 = createR2();
  const kv = createJsonKv();
  const env = {
    DATABASE:
      options.bindLimit === undefined
        ? createSqliteD1(sqlite)
        : createSqliteD1WithBindLimit(sqlite, options.bindLimit),
    KV: kv,
    R2: r2.bucket,
  } as unknown as Env;
  seedActiveMcpWorkspace(sqlite, { workspaceId: 'ws-1', userId: USER, projectId: OWN });
  if (options.role) {
    sqlite
      .prepare('UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?')
      .run(options.role, OWN, USER);
  }
  await storeMcpToken(kv, TOKEN, {
    taskId: 'task-1',
    projectId: OWN,
    userId: USER,
    workspaceId: 'ws-1',
  });

  const seed = (file: FileSeed) => {
    const r2Key = `library/${file.projectId ?? OWN}/${file.id}`;
    sqlite
      .prepare(
        `INSERT INTO project_files (id, project_id, filename, mime_type, size_bytes, description,
           uploaded_by, upload_source, status, r2_key, directory, created_at, updated_at)
         VALUES (?, ?, ?, 'text/plain', ?, ?, ?, ?, 'ready', ?, ?, ?, ?)`
      )
      .run(
        file.id,
        file.projectId ?? OWN,
        file.filename ?? `${file.id}.txt`,
        file.sizeBytes ?? 100,
        file.description ?? null,
        USER,
        file.uploadSource ?? 'agent',
        r2Key,
        file.directory ?? '/',
        file.createdAt ?? '2026-12-01T00:00:00.000Z',
        file.createdAt ?? '2026-12-01T00:00:00.000Z'
      );
    for (const tag of file.tags ?? []) {
      sqlite
        .prepare(`INSERT INTO project_file_tags (file_id, tag, tag_source) VALUES (?, ?, 'user')`)
        .run(file.id, tag);
    }
    r2.objects.add(r2Key);
  };
  const row = (id: string) =>
    sqlite.prepare('SELECT * FROM project_files WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
  const tagsOf = (id: string) =>
    (
      sqlite
        .prepare('SELECT tag FROM project_file_tags WHERE file_id = ? ORDER BY tag')
        .all(id) as {
        tag: string;
      }[]
    ).map((t) => t.tag);
  const app = await createMcpApp();
  const call = (name: string, args: Record<string, unknown>) =>
    callMcpTool(app, env, TOKEN, name, args);
  return { sqlite, env, r2, seed, row, tagsOf, call };
}

beforeEach(() => {
  __resetAdminSettingsCacheForTest();
  vi.mocked(log.info).mockClear();
});

describe('delete_library_file', () => {
  it("refuses another project's file and leaves it intact", async () => {
    const f = await fixture();
    f.seed({ id: 'foreign', projectId: OTHER, tags: ['keep'] });
    const response = await f.call('delete_library_file', { fileId: 'foreign' });
    expect(response.error?.message).toBe('File not found in library');
    expect(f.row('foreign')).toBeDefined();
    expect(f.tagsOf('foreign')).toEqual(['keep']);
    expect(f.r2.objects.has(`library/${OTHER}/foreign`)).toBe(true);
  });

  it('deletes the caller project file, its tags and its object (owner control)', async () => {
    const f = await fixture();
    f.seed({ id: 'mine', directory: '/evidence/', sizeBytes: 321, tags: ['a'] });
    const result = toolResult<{ deleted: boolean; path: string; sizeBytes: number }>(
      await f.call('delete_library_file', { fileId: 'mine' })
    );
    expect(result).toMatchObject({ deleted: true, path: '/evidence/mine.txt', sizeBytes: 321 });
    expect(f.row('mine')).toBeUndefined();
    expect(f.tagsOf('mine')).toEqual([]);
    expect(f.r2.objects.has(`library/${OWN}/mine`)).toBe(false);
    expect(log.info).toHaveBeenCalledWith(
      'mcp.library_file.deleted',
      expect.objectContaining({
        projectId: OWN,
        taskId: 'task-1',
        workspaceId: 'ws-1',
        files: [{ fileId: 'mine', path: '/evidence/mine.txt', sizeBytes: 321 }],
      })
    );
  });

  it('refuses a member without project:update and deletes nothing', async () => {
    const f = await fixture({ role: 'maintainer' });
    f.seed({ id: 'mine' });
    const response = await f.call('delete_library_file', { fileId: 'mine' });
    expect(response.error?.message).toContain("no longer has 'project:update'");
    expect(f.row('mine')).toBeDefined();
  });

  it('hides debug packages from a token without the Operations grant', async () => {
    const f = await fixture();
    f.seed({ id: 'pkg', directory: '/debug-packages/node-1/' });
    const response = await f.call('delete_library_file', { fileId: 'pkg' });
    expect(response.error?.message).toBe('File not found in library');
    expect(f.row('pkg')).toBeDefined();
  });
});

describe('update_library_file', () => {
  it("refuses another project's file and leaves it unchanged", async () => {
    const f = await fixture();
    f.seed({ id: 'foreign', projectId: OTHER, description: 'theirs', tags: ['keep'] });
    const response = await f.call('update_library_file', {
      fileId: 'foreign',
      directory: '/stolen/',
      description: 'mine now',
      removeTags: ['keep'],
    });
    expect(response.error?.message).toBe('File not found in library');
    expect(f.row('foreign')).toMatchObject({ directory: '/', description: 'theirs' });
    expect(f.tagsOf('foreign')).toEqual(['keep']);
  });

  it('moves, renames, describes and retags the caller project file (owner control)', async () => {
    const f = await fixture();
    f.seed({ id: 'mine', tags: ['old', 'stay'], description: 'before' });
    const result = toolResult<Record<string, unknown>>(
      await f.call('update_library_file', {
        fileId: 'mine',
        directory: '/archive/2026/',
        filename: 'renamed.txt',
        description: 'after',
        addTags: ['new'],
        removeTags: ['old'],
      })
    );
    expect(result).toMatchObject({
      path: '/archive/2026/renamed.txt',
      previousPath: '/mine.txt',
      description: 'after',
      tags: ['new', 'stay'],
    });
    expect(f.row('mine')).toMatchObject({
      directory: '/archive/2026/',
      filename: 'renamed.txt',
      description: 'after',
    });
    expect(f.tagsOf('mine')).toEqual(['new', 'stay']);
    expect(log.info).toHaveBeenCalledWith(
      'mcp.library_file.updated',
      expect.objectContaining({
        projectId: OWN,
        fileId: 'mine',
        fromPath: '/mine.txt',
        toPath: '/archive/2026/renamed.txt',
        taskId: 'task-1',
      })
    );
  });

  it('clears the description with an empty string', async () => {
    const f = await fixture();
    f.seed({ id: 'mine', description: 'before' });
    toolResult(await f.call('update_library_file', { fileId: 'mine', description: '' }));
    expect(f.row('mine')?.description).toBeNull();
  });

  it('accepts a repeated tag once instead of failing half way', async () => {
    const f = await fixture();
    f.seed({ id: 'mine', tags: ['old'] });
    const result = toolResult<{ tags: string[] }>(
      await f.call('update_library_file', {
        fileId: 'mine',
        directory: '/moved/',
        addTags: ['new', 'new'],
        removeTags: ['old', 'old'],
      })
    );
    expect(result.tags).toEqual(['new']);
    expect(f.row('mine')?.directory).toBe('/moved/');
    expect(f.tagsOf('mine')).toEqual(['new']);
  });

  it('rejects an invalid tag before changing anything', async () => {
    const f = await fixture();
    f.seed({ id: 'mine', tags: ['old'] });
    const response = await f.call('update_library_file', {
      fileId: 'mine',
      directory: '/moved/',
      removeTags: ['old'],
      addTags: ['Not Valid'],
    });
    expect(response.error).toBeDefined();
    expect(f.row('mine')?.directory).toBe('/');
    expect(f.tagsOf('mine')).toEqual(['old']);
  });

  it('reports a destination collision and leaves the file in place', async () => {
    const f = await fixture();
    f.seed({ id: 'a', filename: 'same.txt', directory: '/x/' });
    f.seed({ id: 'b', filename: 'same.txt', directory: '/' });
    const response = await f.call('update_library_file', { fileId: 'b', directory: '/x/' });
    expect(response.error?.message).toContain('already exists');
    expect(f.row('b')?.directory).toBe('/');
  });

  it('refuses a member without project:update', async () => {
    const f = await fixture({ role: 'viewer' });
    f.seed({ id: 'mine' });
    const response = await f.call('update_library_file', { fileId: 'mine', description: 'x' });
    expect(response.error?.message).toContain("no longer has 'project:update'");
    expect(f.row('mine')?.description).toBeNull();
  });
});

describe('delete_library_files', () => {
  it('deletes only the caller project ids and reports foreign ids as not found', async () => {
    const f = await fixture();
    f.seed({ id: 'mine-1' });
    f.seed({ id: 'mine-2' });
    f.seed({ id: 'foreign', projectId: OTHER });
    const result = toolResult<{ deletedCount: number; notFoundIds: string[] }>(
      await f.call('delete_library_files', { fileIds: ['mine-1', 'foreign', 'mine-2', 'nope'] })
    );
    expect(result.deletedCount).toBe(2);
    expect(result.notFoundIds.sort()).toEqual(['foreign', 'nope']);
    expect(f.row('mine-1')).toBeUndefined();
    expect(f.row('mine-2')).toBeUndefined();
    expect(f.row('foreign')).toBeDefined();
    expect(f.r2.objects.has(`library/${OTHER}/foreign`)).toBe(true);
  });

  it('never matches another project by directory (attack with owner control)', async () => {
    const f = await fixture();
    f.seed({ id: 'foreign', projectId: OTHER, directory: '/evidence/' });
    f.seed({ id: 'mine', directory: '/evidence/' });
    const result = toolResult<{ deletedCount: number }>(
      await f.call('delete_library_files', { directory: '/evidence/' })
    );
    expect(result.deletedCount).toBe(1);
    expect(f.row('mine')).toBeUndefined();
    expect(f.row('foreign')).toBeDefined();
  });

  it('dry run returns exactly what the real run then deletes, with count and bytes', async () => {
    const f = await fixture();
    f.seed({
      id: 'old-agent',
      directory: '/ev/a/',
      sizeBytes: 10,
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    f.seed({
      id: 'old-agent-2',
      directory: '/ev/',
      sizeBytes: 30,
      createdAt: '2026-11-02T00:00:00.000Z',
    });
    f.seed({
      id: 'old-user',
      directory: '/ev/',
      uploadSource: 'user',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    f.seed({ id: 'new-agent', directory: '/ev/', createdAt: '2026-12-20T00:00:00.000Z' });
    f.seed({ id: 'elsewhere', directory: '/keep/', createdAt: '2026-11-01T00:00:00.000Z' });
    const criteria = { directory: '/ev/', createdBefore: '2026-12-01T00:00:00Z', source: 'agent' };

    const preview = toolResult<{
      wouldDeleteCount: number;
      wouldDeleteBytes: number;
      matchedCount: number;
      files: { fileId: string; path: string }[];
    }>(await f.call('delete_library_files', { ...criteria, dryRun: true }));
    expect(preview.files.map((x) => x.fileId)).toEqual(['old-agent', 'old-agent-2']);
    expect(preview.files[0]?.path).toBe('/ev/a/old-agent.txt');
    expect(preview).toMatchObject({ wouldDeleteCount: 2, wouldDeleteBytes: 40, matchedCount: 2 });
    expect(f.row('old-agent')).toBeDefined();
    expect(f.row('old-agent-2')).toBeDefined();

    const done = toolResult<{
      deletedCount: number;
      deletedBytes: number;
      files: { fileId: string }[];
    }>(await f.call('delete_library_files', { fileIds: preview.files.map((x) => x.fileId) }));
    expect(done.files.map((x) => x.fileId)).toEqual(['old-agent', 'old-agent-2']);
    expect(done).toMatchObject({ deletedCount: 2, deletedBytes: 40 });
    for (const id of ['old-user', 'new-agent', 'elsewhere']) expect(f.row(id)).toBeDefined();
  });

  it('honours recursive: false', async () => {
    const f = await fixture();
    f.seed({ id: 'top', directory: '/ev/' });
    f.seed({ id: 'nested', directory: '/ev/sub/' });
    const result = toolResult<{ deletedCount: number }>(
      await f.call('delete_library_files', { directory: '/ev/', recursive: false })
    );
    expect(result.deletedCount).toBe(1);
    expect(f.row('nested')).toBeDefined();
  });

  it('caps each call, deletes oldest first, and discloses the remainder', async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i++) {
      f.seed({
        id: `f${i}`,
        directory: '/ev/',
        sizeBytes: 10,
        createdAt: `2026-11-0${i + 1}T00:00:00.000Z`,
      });
    }
    const result = toolResult<{
      deletedCount: number;
      remainingCount: number;
      remainingBytes: number;
    }>(await f.call('delete_library_files', { directory: '/ev/', limit: 2 }));
    expect(result).toMatchObject({ deletedCount: 2, remainingCount: 3, remainingBytes: 30 });
    expect(f.row('f0')).toBeUndefined();
    expect(f.row('f1')).toBeUndefined();
    expect(f.row('f2')).toBeDefined();
  });

  it('refuses more explicit ids than the per-call maximum', async () => {
    const f = await fixture();
    const ids = Array.from({ length: 501 }, (_, i) => `id-${i}`);
    const response = await f.call('delete_library_files', { fileIds: ids });
    expect(response.error?.message).toContain('At most 500 fileIds per call');
  });

  it('deletes more files than one statement may bind, in one call', async () => {
    const f = await fixture({ bindLimit: 100 });
    const ids = Array.from({ length: 205 }, (_, i) => `bulk-${String(i).padStart(3, '0')}`);
    for (const id of ids) f.seed({ id, directory: '/ev/' });
    const byIds = toolResult<{ deletedCount: number }>(
      await f.call('delete_library_files', { fileIds: ids.slice(0, 103) })
    );
    expect(byIds.deletedCount).toBe(103);
    const byDirectory = toolResult<{ deletedCount: number; remainingCount: number }>(
      await f.call('delete_library_files', { directory: '/ev/' })
    );
    expect(byDirectory).toMatchObject({ deletedCount: 102, remainingCount: 0 });
    // One audit line per committed chunk (90 + 13, then 90 + 12), each naming the caller.
    const audits = vi
      .mocked(log.info)
      .mock.calls.filter(([event]) => event === 'mcp.library_file.deleted')
      .map(([, fields]) => fields as { files: unknown[]; taskId: string; projectId: string });
    expect(audits.map((a) => a.files.length)).toEqual([90, 13, 90, 12]);
    expect(audits.every((a) => a.taskId === 'task-1' && a.projectId === OWN)).toBe(true);
    expect(
      (f.sqlite.prepare('SELECT count(*) AS n FROM project_files').get() as { n: number }).n
    ).toBe(0);
  });

  it('never matches debug packages for a token without the Operations grant', async () => {
    const f = await fixture();
    f.seed({ id: 'pkg', directory: '/debug-packages/node-1/' });
    f.seed({ id: 'mine', directory: '/' });
    const result = toolResult<{ deletedCount: number; notFoundIds: string[] }>(
      await f.call('delete_library_files', { directory: '/' })
    );
    expect(result.deletedCount).toBe(1);
    expect(f.row('pkg')).toBeDefined();
    const byId = toolResult<{ deletedCount: number; notFoundIds: string[] }>(
      await f.call('delete_library_files', { fileIds: ['pkg'] })
    );
    expect(byId).toMatchObject({ deletedCount: 0, notFoundIds: ['pkg'] });
    expect(f.row('pkg')).toBeDefined();
  });

  it('refuses a member without project:update and deletes nothing', async () => {
    const f = await fixture({ role: 'maintainer' });
    f.seed({ id: 'mine', directory: '/ev/' });
    const response = await f.call('delete_library_files', { directory: '/ev/' });
    expect(response.error?.message).toContain("no longer has 'project:update'");
    expect(f.row('mine')).toBeDefined();
  });

  it('rejects ids and directory together', async () => {
    const f = await fixture();
    const response = await f.call('delete_library_files', { fileIds: ['a'], directory: '/' });
    expect(response.error?.message).toBe('Provide exactly one of fileIds or directory');
  });

  it('dry run past the limit discloses the remainder and deletes nothing', async () => {
    const f = await fixture();
    for (let i = 0; i < 3; i++) f.seed({ id: `f${i}`, directory: '/ev/', sizeBytes: 5 });
    const preview = toolResult<{ wouldDeleteCount: number; remainingCount: number }>(
      await f.call('delete_library_files', { directory: '/ev/', limit: 1, dryRun: true })
    );
    expect(preview).toMatchObject({ wouldDeleteCount: 1, remainingCount: 2 });
    for (const id of ['f0', 'f1', 'f2']) expect(f.row(id)).toBeDefined();
  });

  it('reports what was deleted when a later chunk fails', async () => {
    const f = await fixture();
    for (let i = 0; i < 100; i++) {
      f.seed({ id: `p${String(i).padStart(3, '0')}`, directory: '/ev/', sizeBytes: 1 });
    }
    f.r2.state.failOnCall = 2;
    const result = toolResult<{
      partial: boolean;
      deletedCount: number;
      notDeletedIds: string[];
      error: string;
    }>(await f.call('delete_library_files', { directory: '/ev/' }));
    expect(result).toMatchObject({ partial: true, deletedCount: 90 });
    expect(result.notDeletedIds).toHaveLength(10);
    expect(result.error).toContain('R2 unavailable');
    const left = (
      f.sqlite.prepare('SELECT count(*) AS n FROM project_files').get() as { n: number }
    ).n;
    expect(left).toBe(10);
  });
});

describe('update_library_file and debug packages', () => {
  it('hides a debug package from a token without the Operations grant', async () => {
    const f = await fixture();
    f.seed({ id: 'pkg', directory: '/debug-packages/node-1/' });
    const response = await f.call('update_library_file', { fileId: 'pkg', directory: '/mine/' });
    expect(response.error?.message).toBe('File not found in library');
    expect(f.row('pkg')?.directory).toBe('/debug-packages/node-1/');
  });

  it('refuses to move a file into the debug-package folder without the grant', async () => {
    const f = await fixture();
    f.seed({ id: 'mine' });
    const response = await f.call('update_library_file', {
      fileId: 'mine',
      directory: '/debug-packages/hidden/',
    });
    expect(response.error?.message).toBe('Invalid directory path');
    expect(f.row('mine')?.directory).toBe('/');
  });

  it('refuses a description over the configured length', async () => {
    const f = await fixture();
    f.seed({ id: 'mine' });
    const response = await f.call('update_library_file', {
      fileId: 'mine',
      description: 'x'.repeat(2001),
    });
    expect(response.error?.message).toContain('at most 2000 characters');
    expect(f.row('mine')?.description).toBeNull();
    toolResult(
      await f.call('update_library_file', { fileId: 'mine', description: 'x'.repeat(2000) })
    );
    expect(f.row('mine')?.description).toHaveLength(2000);
  });
});
