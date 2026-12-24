/**
 * The bulk delete re-applies its criteria at delete time: a file selected while it matched,
 * then changed before the delete ran, is skipped rather than deleted (real SQL).
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import {
  deleteLibraryFilesInChunks,
  type LibraryDeleteCriteria,
  libraryDeleteCriteriaConditions,
  selectLibraryFilesForDeletion,
} from '../../../src/services/file-library-bulk-delete';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

function fixture() {
  const sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  const insert = (id: string, directory: string) =>
    sqlite
      .prepare(
        `INSERT INTO project_files (id, project_id, filename, mime_type, size_bytes, uploaded_by,
           upload_source, status, r2_key, directory, created_at, updated_at)
         VALUES (?, 'p', ?, 'text/plain', 1, 'u', 'agent', 'ready', ?, ?, '2026-11-01', '2026-11-01')`
      )
      .run(id, `${id}.txt`, `k/${id}`, directory);
  const db = drizzle(createSqliteD1(sqlite), { schema });
  const r2 = { delete: async () => {} } as unknown as R2Bucket;
  const exists = (id: string) =>
    sqlite.prepare('SELECT 1 FROM project_files WHERE id = ?').get(id) !== undefined;
  return { sqlite, db, r2, insert, exists };
}

const criteria: LibraryDeleteCriteria = {
  directory: '/ev/',
  recursive: true,
  excludeDirectoryPrefix: '/debug-packages/',
};

describe('deleteLibraryFilesInChunks', () => {
  it('skips a selected file that moved into an excluded folder before the delete', async () => {
    const f = fixture();
    f.insert('a', '/ev/');
    f.insert('b', '/ev/');
    const selection = await selectLibraryFilesForDeletion(f.db, 'p', criteria, 10);
    expect(selection.files.map((x) => x.id).sort()).toEqual(['a', 'b']);
    f.sqlite
      .prepare(`UPDATE project_files SET directory = '/debug-packages/x/' WHERE id = 'b'`)
      .run();

    const result = await deleteLibraryFilesInChunks(
      f.db,
      f.r2,
      'p',
      selection.files.map((x) => x.id),
      libraryDeleteCriteriaConditions(criteria),
      () => {}
    );
    expect(result).toEqual({ deletedIds: ['a'] });
    expect(f.exists('a')).toBe(false);
    expect(f.exists('b')).toBe(true);
  });

  it('treats the exclusion as exact: a differently cased user folder still matches', async () => {
    const f = fixture();
    f.insert('c', '/Debug-Packages/');
    const selection = await selectLibraryFilesForDeletion(
      f.db,
      'p',
      { directory: '/', recursive: true, excludeDirectoryPrefix: '/debug-packages/' },
      10
    );
    expect(selection.files.map((x) => x.id)).toEqual(['c']);
  });
});
