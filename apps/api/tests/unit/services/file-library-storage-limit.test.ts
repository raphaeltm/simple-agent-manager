/**
 * The project Library storage limit, resolved the way production resolves it and
 * enforced by the real upload path on a real SQL engine. Usage is seeded as file
 * metadata, so no test handles gigabytes.
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { uploadFile } from '../../../src/services/file-library';
import { getMaxTotalBytesPerProject } from '../../../src/services/file-library-config';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const GIB = 1024 ** 3;
const PROJECT = 'project-storage';
const KEY = btoa(String.fromCharCode(...new Uint8Array(32)));
const CONTENT = 'card';

let sqlite: Database.Database;
let db: ReturnType<typeof drizzle<typeof schema>>;
const put = vi.fn(async () => undefined);
const r2 = { put } as unknown as R2Bucket;

/** Seeds usage as two files, so only a real per-project sum sees the whole amount. */
function seedUsage(totalBytes: number, projectId = PROJECT): void {
  const insert = sqlite.prepare(
    `INSERT INTO project_files (id, project_id, filename, mime_type, size_bytes, uploaded_by,
       upload_source, status, r2_key, directory, created_at, updated_at)
     VALUES (@id, @projectId, @id, 'application/octet-stream', @sizeBytes, 'user-1', 'user',
       'ready', @id, '/', '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z')`
  );
  insert.run({ id: `${projectId}-a`, projectId, sizeBytes: GIB });
  insert.run({ id: `${projectId}-b`, projectId, sizeBytes: totalBytes - GIB });
}

function upload(env: Partial<Env> = {}) {
  return uploadFile(
    db,
    r2,
    KEY,
    env as Env,
    PROJECT,
    'user-1',
    'card.txt',
    'text/plain',
    new TextEncoder().encode(CONTENT).buffer
  );
}

function storedFiles(): number {
  return sqlite.prepare('SELECT count(*) FROM project_files').pluck().get() as number;
}

beforeEach(() => {
  put.mockClear();
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.projectFiles, schema.projectFileTags]);
  db = drizzle(createSqliteD1(sqlite), { schema });
});

afterEach(() => sqlite.close());

describe('getMaxTotalBytesPerProject', () => {
  it('defaults to 10 GiB when no override is set', () => {
    expect(getMaxTotalBytesPerProject({} as Env)).toBe(10_737_418_240);
  });

  it('uses LIBRARY_MAX_TOTAL_BYTES_PER_PROJECT when it is set', () => {
    const env = { LIBRARY_MAX_TOTAL_BYTES_PER_PROJECT: '2147483648' } as Env;
    expect(getMaxTotalBytesPerProject(env)).toBe(2 * GIB);
  });
});

describe('uploading near the storage limit', () => {
  it('accepts an upload into a project that already holds the former 2 GiB limit', async () => {
    seedUsage(2 * GIB);

    await expect(upload()).resolves.toMatchObject({ filename: 'card.txt', sizeBytes: 4 });
    expect(put).toHaveBeenCalledTimes(1);
    expect(storedFiles()).toBe(3);
  });

  it('accepts an upload that lands exactly on 10 GiB', async () => {
    seedUsage(10 * GIB - CONTENT.length);

    await expect(upload()).resolves.toMatchObject({ filename: 'card.txt' });
  });

  it('refuses an upload one byte past 10 GiB and stores nothing', async () => {
    seedUsage(10 * GIB - CONTENT.length + 1);

    await expect(upload()).rejects.toThrow('would exceed the 10240 MB storage limit');
    expect(put).not.toHaveBeenCalled();
    expect(storedFiles()).toBe(2);
  });

  it("does not count another project's files", async () => {
    seedUsage(10 * GIB, 'project-other');

    await expect(upload()).resolves.toMatchObject({ filename: 'card.txt' });
  });

  it('enforces a lower override instead of the default', async () => {
    seedUsage(2 * GIB);

    await expect(upload({ LIBRARY_MAX_TOTAL_BYTES_PER_PROJECT: String(2 * GIB) })).rejects.toThrow(
      'would exceed the 2048 MB storage limit'
    );
    expect(put).not.toHaveBeenCalled();
  });
});
