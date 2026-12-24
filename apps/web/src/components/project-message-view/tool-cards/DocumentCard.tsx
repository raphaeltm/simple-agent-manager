import type { ToolCallItem } from '@simple-agent-manager/acp-client';
import { Spinner } from '@simple-agent-manager/ui';
import { type FC, useMemo, useState } from 'react';

import { downloadLibraryFile, getLibraryFilePreviewUrl } from '../../../lib/api/library';
import { FilePreviewModal } from '../../library/FilePreviewModal';
import { LibraryFileCardBody, LibraryFileTombstone } from '../../library/LibraryFileCard';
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
 * Renders a library document tool call (upload / replace / display_from_library)
 * as a rich card with a tiered inline preview:
 *   - image  → lazy-loaded thumbnail
 *   - markdown → clamped source preview with a fade
 *   - other  → icon card
 * Every tier degrades to the icon card on error/oversize/unknown type. Clicking
 * the card opens the full-screen FilePreviewModal.
 */
export const DocumentCard: FC<DocumentCardProps> = ({ item, projectId }) => {
  const data = useMemo(() => extractDocumentCardData(item), [item]);
  const [modalOpen, setModalOpen] = useState(false);
  const [gone, setGone] = useState(false);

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

  const body = (
    <LibraryFileCardBody
      fileName={fileName}
      mimeType={mimeType}
      sizeBytes={sizeBytes}
      label={label}
      caption={caption}
      // The inline tiers read the file only once the tool has produced it.
      previewUrl={state === 'ready' ? previewUrl : undefined}
      onGone={() => setGone(true)}
    />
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
