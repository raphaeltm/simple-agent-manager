/**
 * Selection and chunked deletion for many project library files at once (the
 * `delete_library_files` MCP tool). Deletion itself is `deleteFiles`
 * (`file-library-delete.ts`); this module only decides which files, in what order, and keeps
 * every statement under the D1 bind limit.
 */
import { D1_MAX_BOUND_PARAMETERS } from '@simple-agent-manager/worker-core';
import { and, asc, eq, inArray, lt, not, type SQL, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import type { AppDb } from '../middleware/project-auth';
import { deleteFiles } from './file-library-delete';
import { startsWith } from './file-library-like';

/**
 * Ids per statement. Besides the ids, a statement binds the project and at most six criteria
 * values (excluded-prefix range 2, created-before 1, source 1, directory range 2), so 90 ids
 * stay under the 100-parameter ceiling (97 at most).
 */
export const LIBRARY_DELETE_ID_CHUNK = D1_MAX_BOUND_PARAMETERS - 10;

export interface LibraryDeleteCandidate {
  id: string;
  directory: string;
  filename: string;
  sizeBytes: number;
  uploadSource: string;
  createdAt: string;
}

export interface LibraryDeleteCriteria {
  /** Explicit ids. Exclusive with `directory`. */
  fileIds?: readonly string[];
  /** Folder to delete from. Exclusive with `fileIds`. */
  directory?: string;
  /** With `directory`: include subfolders. */
  recursive?: boolean;
  /** ISO timestamp: only files created strictly before it. */
  createdBefore?: string;
  uploadSource?: 'user' | 'agent';
  /** Files under this folder prefix are invisible to the caller (restricted directories). */
  excludeDirectoryPrefix?: string;
}

export interface LibraryDeleteSelection {
  /** At most `limit` files, oldest first. */
  files: LibraryDeleteCandidate[];
  /** Every file the criteria match, including those past `limit`. */
  matchedCount: number;
  matchedBytes: number;
  /** Requested ids that matched no visible file of this project (explicit-id mode only). */
  notFoundIds: string[];
}

const files = schema.projectFiles;
const candidateColumns = {
  id: files.id,
  directory: files.directory,
  filename: files.filename,
  sizeBytes: files.sizeBytes,
  uploadSource: files.uploadSource,
  createdAt: files.createdAt,
};

/**
 * The criteria as predicates, without the project scope. The selection uses them, and the
 * delete re-applies them (`deleteFiles` `stillMatching`), so a file that stopped matching
 * between the two (moved into a hidden folder, say) is skipped rather than deleted.
 */
export function libraryDeleteCriteriaConditions(criteria: LibraryDeleteCriteria): SQL[] {
  const conditions: SQL[] = [];
  if (criteria.excludeDirectoryPrefix) {
    // Exact and case-sensitive, like `isDebugPackageDirectory` (LIKE would also hide
    // differently-cased user folders).
    conditions.push(not(startsWith(files.directory, criteria.excludeDirectoryPrefix)));
  }
  if (criteria.createdBefore) conditions.push(lt(files.createdAt, criteria.createdBefore));
  if (criteria.uploadSource) conditions.push(eq(files.uploadSource, criteria.uploadSource));
  if (criteria.directory && !criteria.fileIds) {
    conditions.push(
      criteria.recursive
        ? startsWith(files.directory, criteria.directory)
        : eq(files.directory, criteria.directory)
    );
  }
  return conditions;
}

const oldestFirst = (a: LibraryDeleteCandidate, b: LibraryDeleteCandidate) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;

/**
 * Resolve what a delete would remove. Every statement carries `project_id = ?`, so an id from
 * another project is reported in `notFoundIds` and never selected.
 */
export async function selectLibraryFilesForDeletion(
  db: AppDb,
  projectId: string,
  criteria: LibraryDeleteCriteria,
  limit: number
): Promise<LibraryDeleteSelection> {
  if (criteria.fileIds) {
    const requested = [...new Set(criteria.fileIds)];
    const found: LibraryDeleteCandidate[] = [];
    for (let i = 0; i < requested.length; i += LIBRARY_DELETE_ID_CHUNK) {
      const ids = requested.slice(i, i + LIBRARY_DELETE_ID_CHUNK);
      found.push(
        ...(await db
          .select(candidateColumns)
          .from(files)
          .where(
            and(
              eq(files.projectId, projectId),
              ...libraryDeleteCriteriaConditions(criteria),
              inArray(files.id, ids)
            )
          ))
      );
    }
    found.sort(oldestFirst);
    const foundIds = new Set(found.map((file) => file.id));
    return {
      files: found.slice(0, limit),
      matchedCount: found.length,
      matchedBytes: found.reduce((sum, file) => sum + file.sizeBytes, 0),
      notFoundIds: requested.filter((id) => !foundIds.has(id)),
    };
  }

  if (!criteria.directory)
    throw new Error('selectLibraryFilesForDeletion needs fileIds or directory');
  const where = and(eq(files.projectId, projectId), ...libraryDeleteCriteriaConditions(criteria));
  const [totals] = await db
    .select({
      count: sql<number>`count(*)`,
      bytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)`,
    })
    .from(files)
    .where(where);
  const selected = await db
    .select(candidateColumns)
    .from(files)
    .where(where)
    .orderBy(asc(files.createdAt), asc(files.id))
    .limit(limit);
  return {
    files: selected,
    matchedCount: Number(totals?.count ?? 0),
    matchedBytes: Number(totals?.bytes ?? 0),
    notFoundIds: [],
  };
}

export interface ChunkedDeleteResult {
  deletedIds: string[];
  /** Set when a chunk failed: chunks before it are deleted, it and later ones are not known to be. */
  error?: string;
}

/**
 * Delete the given files of one project in bind-limit-sized chunks, re-checking
 * `stillMatching` at delete time. `onChunkDeleted` runs after each chunk with the ids actually
 * deleted, so an audit record exists for every committed chunk. A failing chunk stops the run
 * and is reported with what was already deleted, never thrown away.
 */
export async function deleteLibraryFilesInChunks(
  db: AppDb,
  r2: R2Bucket,
  projectId: string,
  fileIds: readonly string[],
  stillMatching: readonly SQL[],
  onChunkDeleted: (deletedIds: string[]) => void
): Promise<ChunkedDeleteResult> {
  const deletedIds: string[] = [];
  for (let i = 0; i < fileIds.length; i += LIBRARY_DELETE_ID_CHUNK) {
    try {
      const ids = await deleteFiles(
        db,
        r2,
        projectId,
        fileIds.slice(i, i + LIBRARY_DELETE_ID_CHUNK),
        stillMatching
      );
      if (ids.length > 0) onChunkDeleted(ids);
      deletedIds.push(...ids);
    } catch (err) {
      return { deletedIds, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { deletedIds };
}
