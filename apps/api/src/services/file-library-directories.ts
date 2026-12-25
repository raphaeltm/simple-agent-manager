/**
 * File Library directory operations — move files and list directories.
 */

import type {
  DirectoryEntry,
  FileStatus,
  FileUploadSource,
  ProjectFile,
} from '@simple-agent-manager/shared';
import { and, eq, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import type { AppDb } from '../middleware/project-auth';
import { validateDirectory, validateFilename } from './file-library-config';
import { startsWith } from './file-library-like';

// ---------------------------------------------------------------------------
// Row → API type (duplicated from file-library.ts to avoid circular imports)
// ---------------------------------------------------------------------------

function rowToProjectFile(row: schema.ProjectFileRow): ProjectFile {
  return {
    id: row.id,
    projectId: row.projectId,
    filename: row.filename,
    directory: row.directory,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    description: row.description,
    uploadedBy: row.uploadedBy,
    uploadSource: row.uploadSource as FileUploadSource,
    uploadSessionId: row.uploadSessionId,
    uploadTaskId: row.uploadTaskId,
    replacedAt: row.replacedAt,
    replacedBy: row.replacedBy,
    status: row.status as FileStatus,
    extractedTextPreview: row.extractedTextPreview,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Move file (change directory and/or filename)
// ---------------------------------------------------------------------------

export async function moveFile(
  db: AppDb,
  env: Env,
  projectId: string,
  fileId: string,
  move: { directory?: string; filename?: string }
): Promise<ProjectFile> {
  // Fetch existing
  const rows = await db
    .select()
    .from(schema.projectFiles)
    .where(and(eq(schema.projectFiles.id, fileId), eq(schema.projectFiles.projectId, projectId)))
    .limit(1);
  if (!rows[0]) {
    throw errors.notFound('File');
  }

  const existing = rows[0];
  const newDirectory = move.directory ? validateDirectory(move.directory, env) : existing.directory;
  const newFilename = move.filename ?? existing.filename;

  if (move.filename) {
    validateFilename(newFilename, env);
  }

  // Check no change
  if (newDirectory === existing.directory && newFilename === existing.filename) {
    return rowToProjectFile(existing);
  }

  // Check for collision at destination
  const collision = await db
    .select({ id: schema.projectFiles.id })
    .from(schema.projectFiles)
    .where(
      and(
        eq(schema.projectFiles.projectId, projectId),
        eq(schema.projectFiles.directory, newDirectory),
        eq(schema.projectFiles.filename, newFilename)
      )
    )
    .limit(1);
  const collisionRow = collision[0];
  if (collisionRow && collisionRow.id !== fileId) {
    throw errors.conflict(`File "${newFilename}" already exists in directory "${newDirectory}"`);
  }

  const now = new Date().toISOString();
  await db
    .update(schema.projectFiles)
    .set({ directory: newDirectory, filename: newFilename, updatedAt: now })
    .where(and(eq(schema.projectFiles.id, fileId), eq(schema.projectFiles.projectId, projectId)));

  log.info('file_library_move', {
    projectId,
    fileId,
    fromDir: existing.directory,
    toDir: newDirectory,
    fromFilename: existing.filename,
    toFilename: newFilename,
  });

  const updated = await db
    .select()
    .from(schema.projectFiles)
    .where(and(eq(schema.projectFiles.id, fileId), eq(schema.projectFiles.projectId, projectId)))
    .limit(1);
  const updatedRow = updated[0];
  if (!updatedRow) {
    throw new Error(`File ${fileId} disappeared after being moved`);
  }
  return rowToProjectFile(updatedRow);
}

// ---------------------------------------------------------------------------
// List directories
// ---------------------------------------------------------------------------

/**
 * List folders for the Library tree, or every folder whose name matches `search`.
 *
 * A folder is not a stored object: it is the `directory` value of the files in it.
 * There is deliberately no cap on the number of folders: a capped read here would
 * silently drop folders. The result is bounded by the configured per-project file
 * cap (`LIBRARY_MAX_FILES_PER_PROJECT`, default 10,000), since every folder holds at
 * least one file. At that default a request reads at most 10,000 index entries.
 */
export async function listDirectories(
  db: AppDb,
  projectId: string,
  parentDirectory: string = '/',
  search?: string
): Promise<DirectoryEntry[]> {
  const rows = search
    ? await listMatchingDirectories(db, projectId, search)
    : await listChildDirectories(db, projectId, parentDirectory);

  return rows
    .flatMap(({ path, fileCount }) => {
      const name = path.split('/').filter(Boolean).at(-1);
      if (name === undefined) {
        // Every returned path has at least one non-empty segment (children are
        // longer than their parent; search matches a non-empty segment), so this
        // should never happen. Skip defensively rather than surface a corrupt entry.
        log.warn('file_library_list_directories.invalid_path_skipped', { projectId, path });
        return [];
      }
      return [{ path, name, fileCount: Number(fileCount) }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Immediate child folders of `parent`, computed in SQL so only the children are
 * returned. A child is `parent` plus the next path segment of any descendant
 * folder; `fileCount` counts files directly in that child (not deeper).
 * The prefix is an exact range on the `(project_id, directory)` index, so `_` in
 * folder names is literal and only the parent's descendants are read.
 */
async function listChildDirectories(
  db: AppDb,
  projectId: string,
  parent: string
): Promise<Array<{ path: string; fileCount: number }>> {
  const directory = schema.projectFiles.directory;
  const rest = sql`substr(${directory}, length(${parent}) + 1)`;
  const child = sql<string>`${parent} || substr(${rest}, 1, instr(${rest}, '/'))`;
  return db
    .select({
      path: child,
      fileCount: sql<number>`sum(CASE WHEN ${directory} = ${child} THEN 1 ELSE 0 END)`,
    })
    .from(schema.projectFiles)
    .where(
      and(
        eq(schema.projectFiles.projectId, projectId),
        startsWith(directory, parent),
        sql`instr(${rest}, '/') > 0`
      )
    )
    .groupBy(child);
}

/** Every folder in the project with at least one path segment containing `search`. */
async function listMatchingDirectories(
  db: AppDb,
  projectId: string,
  search: string
): Promise<Array<{ path: string; fileCount: number }>> {
  // Segment matching uses JavaScript case folding, which SQLite's ASCII-only
  // lower() cannot reproduce for non-ASCII names, so the filter runs here.
  const rows = await db
    .select({ path: schema.projectFiles.directory, fileCount: sql<number>`count(*)` })
    .from(schema.projectFiles)
    .where(eq(schema.projectFiles.projectId, projectId))
    .groupBy(schema.projectFiles.directory);
  const searchLower = search.toLowerCase();
  return rows.filter((row) =>
    row.path
      .split('/')
      .filter(Boolean)
      .some((segment) => segment.toLowerCase().includes(searchLower))
  );
}
