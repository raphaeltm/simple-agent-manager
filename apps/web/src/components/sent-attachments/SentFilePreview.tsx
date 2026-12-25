/** A file a person sent, in the app's one viewer (`LibraryPreviewProvider`). */
import { useMemo } from 'react';

import type { SentPreviewRequest } from '../library/library-preview-context';
import type { GalleryPaging } from '../shared-file-viewer/GalleryNav';
import { sentFile } from './sent-file';
import { SentViewer } from './SentAttachmentDialog';

const ALONE: GalleryPaging = { index: 0, count: 1, onNavigate: () => {} };

export function SentFilePreview({
  request,
  paging = ALONE,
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
  return <SentViewer file={file} {...paging} onClose={onClose} />;
}
