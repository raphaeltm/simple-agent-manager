/**
 * Opens one library file's preview by ID, wherever the file is referenced from.
 *
 * Callers only need the ID. The file's metadata is read on its own — one small request,
 * skipped when the library page has already seeded it from a row — so the chat's Related panel
 * and a direct `?preview=` link open the file without waiting for the library index sweep.
 */
import { Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';

import { useQueryScope } from '../../hooks/useQueryScope';
import { downloadLibraryFile, getLibraryFilePreviewUrl } from '../../lib/api/library';
import { libraryFileQueryOptions } from '../../lib/query-options';
import type { GalleryPaging } from '../shared-file-viewer/GalleryNav';
import { FilePreviewModal } from './FilePreviewModal';
import type { PreviewPresentation } from './PreviewFrame';
import { PreviewShell } from './PreviewShell';

export interface LibraryFilePreviewProps {
  projectId: string;
  fileId: string;
  /** Shown while the metadata loads, so the viewer opens with the file's name. */
  filename?: string;
  /** Open the comments panel on this thread, from a comment deep link. */
  commentThreadId?: string | null;
  /** See `PreviewFrame`. The Library page shows its own files as a screen. */
  presentation?: PreviewPresentation;
  /** Offered as "Open in Library" when the preview was opened from elsewhere. */
  onOpenInLibrary?: () => void;
  /** Set when the file is one of several to page through. */
  paging?: GalleryPaging;
  onClose: () => void;
}

export function LibraryFilePreview({
  projectId,
  fileId,
  filename,
  commentThreadId = null,
  presentation = 'screen',
  onOpenInLibrary,
  paging,
  onClose,
}: LibraryFilePreviewProps) {
  const queryScope = useQueryScope();
  const metadata = useQuery({
    ...libraryFileQueryOptions(queryScope, projectId, fileId),
    enabled: Boolean(queryScope),
  });

  if (!metadata.data) {
    return (
      <PreviewShell
        title={filename ?? 'Opening file'}
        presentation={presentation}
        paging={paging}
        onClose={onClose}
        testId="library-file-preview-placeholder"
        loaded={false}
      >
        <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
          {metadata.isError ? (
            <p role="alert" className="m-0 max-w-sm text-sm text-fg-muted">
              This file couldn&apos;t be opened. It may have been deleted.
            </p>
          ) : (
            <Spinner size="lg" />
          )}
        </div>
      </PreviewShell>
    );
  }

  return (
    <FilePreviewModal
      projectId={projectId}
      file={metadata.data}
      previewUrl={getLibraryFilePreviewUrl(projectId, fileId)}
      onClose={onClose}
      onDownload={() => downloadLibraryFile(projectId, fileId)}
      initialCommentThreadId={commentThreadId}
      presentation={presentation}
      onOpenInLibrary={onOpenInLibrary}
      paging={paging}
    />
  );
}
