/**
 * A Library file as a file card reads it: one request for its facts, made with the reader's
 * own access and shared by every card, list and preview showing that file.
 */
import { queryOptions } from '@tanstack/react-query';

import { ApiClientError } from '../../lib/api/client';
import { getLibraryFilePreviewUrl } from '../../lib/api/library';
import { libraryFileQueryOptions } from '../../lib/query-options';
import type { CardFile } from '../file-card/file-still';

/** Gone (404) and not yours (403) are answers, not faults: asking again changes nothing. */
export function refusalStatus(error: unknown): 403 | 404 | null {
  if (!(error instanceof ApiClientError)) return null;
  return error.status === 404 || error.status === 403 ? error.status : null;
}

export function libraryFileFactsQuery(queryScope: string, projectId: string, fileId: string) {
  return queryOptions({
    ...libraryFileQueryOptions(queryScope, projectId, fileId),
    enabled: Boolean(queryScope),
    // One retry for a fault, as everywhere in the app; none for a refusal.
    retry: (failures: number, error: unknown) => refusalStatus(error) === null && failures < 1,
  });
}

export interface LibraryFileFacts {
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  updatedAt?: string;
}

/**
 * The file as the card parts see it. With `read` false nothing but the facts is used: no
 * picture, cover or frame is fetched (a row in a list of files).
 */
export function libraryCardFile(
  projectId: string,
  fileId: string,
  facts: LibraryFileFacts | undefined,
  read: boolean
): CardFile {
  return {
    name: facts?.filename ?? '',
    mimeType: facts?.mimeType ?? '',
    sizeBytes: facts?.sizeBytes,
    source:
      facts && read
        ? {
            from: 'library',
            url: getLibraryFilePreviewUrl(projectId, fileId),
            version: facts.updatedAt,
          }
        : undefined,
  };
}
