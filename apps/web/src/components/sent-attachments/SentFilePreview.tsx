/**
 * A file a person sent, opened from a conversation's gallery: in the Library viewer's window, so
 * paging between it and an agent's files changes the file and not the frame around it.
 */
import { useMemo } from 'react';

import type { SentPreviewRequest } from '../library/library-preview-context';
import { PreviewShell } from '../library/PreviewShell';
import type { GalleryPaging } from '../shared-file-viewer/GalleryNav';
import { sentFile } from './sent-file';
import { SentBody, SentHeaderDownload, sentMeta } from './SentAttachmentDialog';

export function SentFilePreview({
  request,
  paging,
  onClose,
}: {
  request: SentPreviewRequest;
  paging?: GalleryPaging;
  onClose: () => void;
}) {
  const { projectId, sessionId, attachment } = request;
  const file = useMemo(
    () => sentFile(projectId, sessionId, attachment),
    [projectId, sessionId, attachment]
  );
  return (
    <PreviewShell
      title={attachment.filename}
      meta={sentMeta(file)}
      actions={<SentHeaderDownload file={file} look="icon" />}
      presentation="overlay"
      paging={paging}
      onClose={onClose}
      testId="sent-attachment-viewer"
    >
      {/* Remounts per file, so zoom, playback and a failed load never carry over. */}
      <SentBody key={attachment.uploadId} file={file} />
    </PreviewShell>
  );
}
