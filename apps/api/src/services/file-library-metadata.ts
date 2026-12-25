/**
 * Project library metadata edits that change neither content nor location.
 * Moves and renames are `moveFile` (`file-library-directories.ts`); tags are `updateTags`.
 */
import { and, eq } from 'drizzle-orm';

import * as schema from '../db/schema';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import type { AppDb } from '../middleware/project-auth';

/** Set (string) or clear (null) a file's description. The file must belong to `projectId`. */
export async function updateFileDescription(
  db: AppDb,
  projectId: string,
  fileId: string,
  description: string | null
): Promise<void> {
  const files = schema.projectFiles;
  const updated = await db
    .update(files)
    .set({ description, updatedAt: new Date().toISOString() })
    .where(and(eq(files.id, fileId), eq(files.projectId, projectId)))
    .returning({ id: files.id });
  if (updated.length === 0) {
    throw errors.notFound('File');
  }
  log.info('file_library_description_updated', {
    projectId,
    fileId,
    cleared: description === null,
  });
}
