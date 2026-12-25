import type { ToolCallItem } from '@simple-agent-manager/acp-client';
import { Spinner } from '@simple-agent-manager/ui';
import { type FC, useMemo, useState } from 'react';

import { downloadLibraryFile, getLibraryFilePreviewUrl } from '../../../lib/api/library';
import { FILE_PREVIEW_INLINE_MAX_BYTES, isHtmlMime, isMarkdownMime } from '../../../lib/file-utils';
import { type CardFile, isVisualStill, stillKindOf } from '../../file-card/file-still';
import { FileStillTile, FileSummaryRow } from '../../file-card/FileCard';
import { MarkdownSnippet } from '../../file-card/MarkdownSnippet';
import { FilePreviewModal } from '../../library/FilePreviewModal';
import { LibraryFileTombstone } from '../../library/LibraryFileCard';
import { type FileWithTags, FOCUS_RING } from '../../library/types';
import { extractDocumentCardData } from './document-card-data';

export interface DocumentCardProps {
  item: ToolCallItem;
  /** Project the card belongs to. Required to build preview URLs / open the modal. */
  projectId?: string;
}

/** Human labels for the tool that produced the card. */
const TOOL_LABELS: Record<string, string> = {
  upload_to_library: 'Document added',
  replace_library_file: 'Document updated',
  display_from_library: 'Document',
};

/**
 * Renders a library document tool call (upload / replace / display_from_library) as a card
 * built from the shared file-card parts: the typed icon, name and facts, then
 *   - image    → the picture
 *   - video    → a frame with a play mark and the video's length
 *   - PDF      → its first page as the cover, and its page count
 *   - markdown → the first lines of the source, with a fade
 * Every tier degrades to the icon and facts on error, oversize or an unknown type. Clicking
 * the card opens the full-screen FilePreviewModal.
 */
export const DocumentCard: FC<DocumentCardProps> = ({ item, projectId }) => {
  const data = useMemo(() => extractDocumentCardData(item), [item]);
  const [modalOpen, setModalOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const [stillFailed, setStillFailed] = useState(false);

  const { state, fileId, fileName, mimeType, sizeBytes, caption, tool } = data;
  const label = TOOL_LABELS[tool] ?? 'Document';

  const canPreview = Boolean(projectId && fileId);
  const previewUrl = canPreview
    ? getLibraryFilePreviewUrl(projectId as string, fileId as string)
    : undefined;

  const openModal = () => {
    if (canPreview) setModalOpen(true);
  };

  // ── Tombstone: the referenced file is gone ────────────────────────────────
  if (state === 'tombstone' || gone) {
    return (
      <LibraryFileTombstone
        fileName={fileName}
        className="glass-surface rounded-md border border-border-default px-3 py-2.5 my-1"
      />
    );
  }

  // ── Pending: the tool is still running ────────────────────────────────────
  if (state === 'pending') {
    return (
      <div
        className="glass-surface rounded-md border border-border-default px-3 py-2.5 flex items-center gap-2.5 my-1"
        role="status"
        aria-label="Preparing document"
      >
        <Spinner size="sm" />
        <div className="text-sm text-fg-muted truncate min-w-0">
          Preparing {fileName ?? 'document'}…
        </div>
      </div>
    );
  }

  const clickable = canPreview && state === 'ready';

  // The file is read only once the tool has produced it. A tool result carries no version of
  // the file, so the card for a replacement names its own call: its cover is drawn from the
  // file as replaced, not taken from the one kept for the file before.
  const version = tool === 'replace_library_file' ? item.toolCallId : undefined;
  const file: CardFile = {
    name: fileName ?? '',
    mimeType: mimeType ?? '',
    sizeBytes,
    source:
      state === 'ready' && previewUrl ? { from: 'library', url: previewUrl, version } : undefined,
  };
  const visual = isVisualStill(stillKindOf(file)) && !stillFailed;
  const withinInlineCap = sizeBytes === undefined || sizeBytes <= FILE_PREVIEW_INLINE_MAX_BYTES;
  const snippetUrl =
    file.source && withinInlineCap && isMarkdownMime(file.mimeType, file.name)
      ? previewUrl
      : undefined;

  const body = (
    <div className="flex min-w-0 flex-col gap-2">
      {/* A picture is shown below at its own shape, so the row keeps its typed icon. */}
      <FileSummaryRow
        file={file}
        lead={label}
        // Nor is a picture that would not draw asked for again as a thumbnail.
        read={!visual && !stillFailed}
        wrapName={false}
        onGone={() => setGone(true)}
      />
      {visual && (
        <FileStillTile
          file={file}
          alt={fileName ?? 'Document preview'}
          onFailed={() => setStillFailed(true)}
        />
      )}
      {snippetUrl && <MarkdownSnippet previewUrl={snippetUrl} onGone={() => setGone(true)} />}
      {caption && <div className="text-xs break-words text-fg-secondary">{caption}</div>}
      {isHtmlMime(file.mimeType, file.name) && (
        <div className="text-xs text-fg-muted">Interactive · tap to open</div>
      )}
    </div>
  );

  return (
    <>
      <div className="my-1">
        {clickable ? (
          <button
            type="button"
            onClick={openModal}
            aria-label={`Open ${fileName ?? 'document'}`}
            className={`w-full text-left glass-surface rounded-md border border-border-default px-3 py-2.5 cursor-pointer hover:bg-surface-hover transition-colors ${FOCUS_RING}`}
          >
            {body}
          </button>
        ) : (
          <div className="glass-surface rounded-md border border-border-default px-3 py-2.5">
            {body}
          </div>
        )}
      </div>

      {modalOpen && canPreview && previewUrl && (
        <FilePreviewModal
          projectId={projectId as string}
          file={
            {
              id: fileId as string,
              projectId: projectId as string,
              filename: fileName ?? 'Document',
              mimeType: mimeType ?? 'application/octet-stream',
              sizeBytes: sizeBytes ?? 0,
            } as unknown as FileWithTags
          }
          previewUrl={previewUrl}
          onClose={() => setModalOpen(false)}
          onDownload={() => downloadLibraryFile(projectId as string, fileId as string)}
        />
      )}
    </>
  );
};
