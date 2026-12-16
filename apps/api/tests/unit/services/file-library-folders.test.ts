/**
 * Library folders on a real SQL engine: no folder cap, a complete folder tree and
 * search past the old 500-folder cap, and LIKE filters that treat `_` literally.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { listDirectories, listFiles, uploadFile } from '../../../src/services/file-library';
import { createDeclaredIndexes, createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const PROJECT = 'project-folders';
const OTHER_PROJECT = 'project-other';
const KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
// More folders than the former LIBRARY_MAX_DIRECTORIES_PER_PROJECT default (500),
// and not a round number, so no listing can pass by stopping at a clean boundary.
const FOLDER_COUNT = 613;

let sqlite: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;
let seq = 0;

function insertFile(directory: string, filename: string, projectId = PROJECT): void {
  seq++;
  const id = `file-${String(seq).padStart(6, '0')}`;
  sqlite
    .prepare(
      `INSERT INTO project_files (id, project_id, filename, mime_type, size_bytes, uploaded_by,
         upload_source, status, r2_key, directory, created_at, updated_at)
       VALUES (?, ?, ?, 'text/plain', 10, 'user-1', 'user', 'ready', ?, ?, ?, ?)`
    )
    .run(
      id,
      projectId,
      filename,
      `library/${projectId}/${id}`,
      directory,
      '2026-12-16T10:00:00Z',
      '2026-12-16T10:00:00Z'
    );
}

function folderName(i: number): string {
  return `post-${String(i).padStart(3, '0')}`;
}

const r2 = { put: async () => undefined } as unknown as R2Bucket;

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.projectFiles, schema.projectFileTags]);
  db = drizzle(createSqliteD1(sqlite), { schema });
  seq = 0;
});

afterEach(() => sqlite.close());

describe('uploading into folders', () => {
  it('accepts a new folder when the project already has more than 500 folders', async () => {
    for (let i = 0; i < FOLDER_COUNT; i++) insertFile(`/drafts/${folderName(i)}/`, 'x-card.png');

    const created = await uploadFile(
      db,
      r2,
      KEY,
      {} as Env,
      PROJECT,
      'user-1',
      'x-card.png',
      'image/png',
      new TextEncoder().encode('card').buffer,
      { directory: '/drafts/new-post/' }
    );

    expect(created.directory).toBe('/drafts/new-post/');
    const stored = sqlite
      .prepare(
        'SELECT count(DISTINCT directory) AS folders FROM project_files WHERE project_id = ?'
      )
      .get(PROJECT) as { folders: number };
    expect(stored.folders).toBe(FOLDER_COUNT + 1);
  });

  it('still enforces the per-project file cap', async () => {
    for (let i = 0; i < 3; i++) insertFile(`/drafts/${folderName(i)}/`, 'x-card.png');
    const env = { LIBRARY_MAX_FILES_PER_PROJECT: '3' } as Env;

    await expect(
      uploadFile(db, r2, KEY, env, PROJECT, 'user-1', 'a.txt', 'text/plain', new ArrayBuffer(4), {
        directory: '/drafts/new-post/',
      })
    ).rejects.toThrow('Project has reached the maximum of 3 files');
    // Control: the same upload is accepted once there is room.
    sqlite
      .prepare("DELETE FROM project_files WHERE filename = 'x-card.png' AND directory = ?")
      .run(`/drafts/${folderName(0)}/`);
    await expect(
      uploadFile(db, r2, KEY, env, PROJECT, 'user-1', 'a.txt', 'text/plain', new ArrayBuffer(4), {
        directory: '/drafts/new-post/',
      })
    ).resolves.toMatchObject({ directory: '/drafts/new-post/' });
  });
});

describe('listDirectories', () => {
  it('lists every child folder past the old cap, with direct file counts', async () => {
    for (let i = 0; i < FOLDER_COUNT; i++) insertFile(`/drafts/${folderName(i)}/`, 'x-card.png');
    insertFile(`/drafts/${folderName(7)}/`, 'notes.md');
    insertFile('/drafts/', 'index.md');
    insertFile('/marketing/', 'plan.md');
    insertFile('/marketing/brand/logos/', 'logo.svg'); // `brand` has no direct files
    insertFile('/', 'root.md');
    insertFile('/elsewhere/', 'other.md', OTHER_PROJECT);

    const root = await listDirectories(db, PROJECT, '/');
    expect(root).toEqual([
      { path: '/drafts/', name: 'drafts', fileCount: 1 },
      { path: '/marketing/', name: 'marketing', fileCount: 1 },
    ]);

    const drafts = await listDirectories(db, PROJECT, '/drafts/');
    expect(drafts).toHaveLength(FOLDER_COUNT);
    expect(drafts.at(-1)).toEqual({
      path: `/drafts/${folderName(FOLDER_COUNT - 1)}/`,
      name: folderName(FOLDER_COUNT - 1),
      fileCount: 1,
    });
    expect(drafts.find((d) => d.name === folderName(7))?.fileCount).toBe(2);

    expect(await listDirectories(db, PROJECT, '/marketing/')).toEqual([
      { path: '/marketing/brand/', name: 'brand', fileCount: 0 },
    ]);
    expect(await listDirectories(db, PROJECT, '/marketing/brand/logos/')).toEqual([]);
  });

  it('treats underscores in the parent folder literally', async () => {
    insertFile('/team_docs/specs/', 'a.md');
    insertFile('/team_docs/', 'b.md');
    insertFile('/teamxdocs/wrong/', 'c.md'); // would match if `_` were a wildcard

    expect(await listDirectories(db, PROJECT, '/team_docs/')).toEqual([
      { path: '/team_docs/specs/', name: 'specs', fileCount: 1 },
    ]);
    expect(await listDirectories(db, PROJECT, '/teamxdocs/')).toEqual([
      { path: '/teamxdocs/wrong/', name: 'wrong', fileCount: 1 },
    ]);
  });

  it('matches folder names case-sensitively, the way they are stored', async () => {
    insertFile('/Docs/guides/', 'a.md');
    insertFile('/docs/notes/', 'b.md');

    expect((await listDirectories(db, PROJECT, '/Docs/')).map((d) => d.path)).toEqual([
      '/Docs/guides/',
    ]);
    expect((await listDirectories(db, PROJECT, '/docs/')).map((d) => d.path)).toEqual([
      '/docs/notes/',
    ]);
  });

  it('reads child folders through an index range on (project_id, directory)', async () => {
    createDeclaredIndexes(sqlite, [schema.projectFiles]);
    const issued: Array<{ sql: string; params: unknown[] }> = [];
    const d1 = createSqliteD1(sqlite);
    const recording = {
      ...d1,
      prepare(query: string) {
        const statement = d1.prepare(query);
        return Object.assign(Object.create(statement), {
          bind(...params: unknown[]) {
            issued.push({ sql: query, params });
            return statement.bind(...params);
          },
        });
      },
    } as unknown as D1Database;
    insertFile('/drafts/a/', 'x.md');

    await listDirectories(drizzle(recording, { schema }), PROJECT, '/drafts/');

    expect(issued).toHaveLength(1);
    const [{ sql, params }] = issued;
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string;
    }>;
    expect(plan.map((row) => row.detail).join('\n')).toMatch(
      /USING (COVERING )?INDEX idx_project_files_project_(dir|dir_filename) \(project_id=\? AND directory>\? AND directory<\?\)/
    );
  });

  it('searches every folder past the old cap, by any path segment, case-insensitively', async () => {
    for (let i = 0; i < FOLDER_COUNT; i++) insertFile(`/drafts/${folderName(i)}/`, 'x-card.png');
    insertFile('/Archive/Post-612-notes/', 'n.md');
    insertFile('/elsewhere/post-612/', 'other.md', OTHER_PROJECT);

    const found = await listDirectories(db, PROJECT, '/', 'POST-612');
    expect(found.map((d) => d.path)).toEqual(['/drafts/post-612/', '/Archive/Post-612-notes/']);

    // Every folder is visible to search, not only the first 500.
    const all = await listDirectories(db, PROJECT, '/', 'drafts');
    expect(all).toHaveLength(FOLDER_COUNT);
  });
});

describe('listFiles folder and filename filters', () => {
  beforeEach(() => {
    insertFile('/team_docs/', 'x_card.png');
    insertFile('/team_docs/deep/', 'y.md');
    insertFile('/teamxdocs/', 'xycard.png');
    insertFile('/debug-packages/pkg-1/', 'debug.tar.gz');
    insertFile('/', 'root_x_card.txt');
  });

  it('lists recursively under a folder whose name has an underscore', async () => {
    const result = await listFiles(db, {} as Env, PROJECT, {
      directory: '/team_docs/',
      recursive: true,
    });
    expect(result.files.map((f) => f.filename).sort()).toEqual(['x_card.png', 'y.md']);
    expect(result.total).toBe(2);
  });

  it('lists recursively under a folder by its exact, case-sensitive name', async () => {
    insertFile('/Team_docs/', 'upper.md');
    const result = await listFiles(db, {} as Env, PROJECT, {
      directory: '/Team_docs/',
      recursive: true,
    });
    expect(result.files.map((f) => f.filename)).toEqual(['upper.md']);
    expect(result.total).toBe(1);
  });

  it('finds filenames containing an underscore, without treating it as a wildcard', async () => {
    const result = await listFiles(db, {} as Env, PROJECT, { search: 'x_card' });
    expect(result.files.map((f) => f.filename).sort()).toEqual(['root_x_card.txt', 'x_card.png']);
    expect(result.total).toBe(2);
  });

  it('excludes restricted folders from both the page and the total', async () => {
    const options = { excludeDirectoryPrefix: '/debug-packages/' };
    const hidden = await listFiles(db, {} as Env, PROJECT, { recursive: true }, options);
    expect(hidden.files.map((f) => f.filename)).not.toContain('debug.tar.gz');
    expect(hidden.total).toBe(4);

    // Control: without the exclusion the restricted file is listed and counted.
    const all = await listFiles(db, {} as Env, PROJECT, { recursive: true });
    expect(all.files.map((f) => f.filename)).toContain('debug.tar.gz');
    expect(all.total).toBe(5);
  });
});
