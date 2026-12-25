import type { TaskAttachment } from '@simple-agent-manager/shared';
import { createContext, useContext } from 'react';
import * as v from 'valibot';

/** One Library file to show in the in-place preview. */
export interface LibraryPreviewRequest {
  projectId: string;
  fileId: string;
  /** Shown while the file's metadata loads, so the viewer opens with its name. */
  filename?: string;
  /** Open with the comments panel on this thread. */
  commentThreadId?: string | null;
  /** The card it was opened from, when that card is in a gallery (`useFileGalleryItem`). */
  galleryItemId?: string;
  /** That gallery (`FileGalleryScope`'s `id`), filled in when it opens; it outlives a reload. */
  galleryId?: string;
}

/** One file a person sent, opened from a gallery so it can be paged to and from. */
export interface SentPreviewRequest {
  projectId: string;
  /** The chat it was sent in: the file is kept under it. */
  sessionId: string;
  attachment: TaskAttachment;
  galleryItemId?: string;
  galleryId?: string;
}

/** What the app's one viewer can show. */
export type FilePreviewRequest = LibraryPreviewRequest | SentPreviewRequest;

export function isSentPreview(request: FilePreviewRequest): request is SentPreviewRequest {
  return 'attachment' in request;
}

export type OpenLibraryFile = (request: FilePreviewRequest) => void;

export const LibraryPreviewContext = createContext<OpenLibraryFile | null>(null);

/**
 * Opens a Library file over the current screen (`LibraryPreviewProvider`). Null outside the
 * provider, where a caller falls back to its plain link.
 */
export function useLibraryPreview(): OpenLibraryFile | null {
  return useContext(LibraryPreviewContext);
}

/** The history-state key holding the open preview (`LibraryPreviewProvider`). */
export const LIBRARY_PREVIEW_STATE_KEY = 'samLibraryPreview';

// History state survives reloads and is shared with every page's own keys, so it is read through
// a schema rather than trusted (a malformed value opens nothing).
const PreviewStateSchema = v.object({
  projectId: v.pipe(v.string(), v.minLength(1)),
  fileId: v.pipe(v.string(), v.minLength(1)),
  filename: v.optional(v.string()),
  commentThreadId: v.optional(v.nullable(v.string())),
  galleryItemId: v.optional(v.string()),
  galleryId: v.optional(v.string()),
});

const SentPreviewStateSchema = v.object({
  projectId: v.pipe(v.string(), v.minLength(1)),
  sessionId: v.pipe(v.string(), v.minLength(1)),
  attachment: v.object({
    uploadId: v.pipe(v.string(), v.minLength(1)),
    filename: v.string(),
    size: v.number(),
    contentType: v.string(),
  }),
  galleryItemId: v.optional(v.string()),
  galleryId: v.optional(v.string()),
});

/** The preview a history entry's state holds open, or null. */
export function readFilePreview(state: unknown): FilePreviewRequest | null {
  if (!state || typeof state !== 'object') return null;
  const parsed = v.safeParse(
    v.union([SentPreviewStateSchema, PreviewStateSchema]),
    (state as Record<string, unknown>)[LIBRARY_PREVIEW_STATE_KEY]
  );
  return parsed.success ? parsed.output : null;
}
