/**
 * The viewer for a file a person sent: the picture, the video, the recording or the PDF, read
 * back from the chat it was sent in; any other kind as a download. It asks first whether the
 * file is still kept, so a file that is gone says so instead of showing a broken player.
 */
import { Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { checkSentAttachment } from '../../lib/api/chat-attachments';
import { formatFileSize } from '../../lib/file-utils';
import { fileInfo } from '../file-card/file-still';
import { PdfPreview } from '../library/FilePreviewContent';
import { AttachmentPreviewFallback } from '../project-chat/attachments/AttachmentPreviewFallback';
import { AttachmentViewerFrame } from '../shared-file-viewer/AttachmentViewerFrame';
import { AudioViewer } from '../shared-file-viewer/AudioViewer';
import { ImageViewer } from '../shared-file-viewer/ImageViewer';
import { VideoViewer } from '../shared-file-viewer/VideoViewer';
import type { SentFile } from './sent-file';

/** How long an answer about one file is reused while paging back and forth (ms). */
const SENT_ATTACHMENT_CHECK_STALE_MS = 60_000;

const DOWNLOAD_LINK =
  'sam-raised inline-flex min-h-11 items-center gap-1.5 rounded-[var(--sam-radius-control)] px-3 text-[13px] font-medium text-fg-primary no-underline hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

function DownloadLink({ file, compact = false }: { file: SentFile; compact?: boolean }) {
  if (!file.downloadUrl) return null;
  return (
    <a
      href={file.downloadUrl}
      download={file.attachment.filename}
      aria-label={`Download ${file.attachment.filename}`}
      data-testid="sent-attachment-download"
      className={`${DOWNLOAD_LINK} ${compact ? 'shrink-0' : ''}`}
    >
      <Download size={15} aria-hidden="true" />
      <span className={compact ? 'hidden sm:inline' : ''}>Download</span>
    </a>
  );
}

/** Whether the file is still kept. The header and the body ask once between them. */
function useSentCheck({ url, downloadUrl, viewer }: SentFile) {
  const queryScope = useQueryScope();
  return useQuery({
    queryKey: [queryScope, 'sent-attachment', url],
    queryFn: () => checkSentAttachment(url ?? '', downloadUrl ?? '', viewer !== null),
    enabled: Boolean(queryScope) && url !== null,
    staleTime: SENT_ATTACHMENT_CHECK_STALE_MS,
    retry: 1,
  });
}

function SentBody({ file }: { file: SentFile }) {
  const { attachment, url, downloadUrl, viewer } = file;
  const info = fileInfo(file.card);
  const check = useSentCheck(file);
  const download = <DownloadLink file={file} />;

  if (url === null || check.data === 'gone') {
    return (
      <AttachmentPreviewFallback
        info={info}
        title="No longer available"
        body="This file is not kept any more. The agent received it when the message was sent."
      />
    );
  }
  if (check.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center" role="status" aria-label="Loading">
        <Spinner size="md" />
      </div>
    );
  }
  if (check.isError) {
    return (
      <AttachmentPreviewFallback
        info={info}
        title="This file could not be loaded"
        body="Check your connection and open it again, or download it."
        action={download}
      />
    );
  }
  const cannotShow = (title: string) => (
    <AttachmentPreviewFallback
      info={info}
      title={title}
      body="Download it to open it."
      action={download}
    />
  );
  if (check.data === 'download' || viewer === null) {
    return cannotShow(viewer === null ? info.typeLabel : "This file can't be shown here");
  }
  switch (viewer) {
    case 'image':
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <ImageViewer
            src={url}
            fileName={attachment.filename}
            fileSize={attachment.size}
            errorFallback={cannotShow("This image can't be shown in the browser")}
          />
        </div>
      );
    case 'video':
      return (
        <div className="min-h-0 flex-1 bg-black">
          <VideoViewer
            src={url}
            filename={attachment.filename}
            fallback={cannotShow("This video can't play in your browser")}
          />
        </div>
      );
    case 'audio':
      return (
        <AudioViewer
          src={url}
          filename={attachment.filename}
          fallback={cannotShow("This audio can't play in your browser")}
        />
      );
    case 'pdf':
      return (
        <div className="min-h-0 flex-1 overflow-auto">
          <PdfPreview
            src={url}
            filename={attachment.filename}
            onDownload={() => {
              if (downloadUrl) window.open(downloadUrl, '_blank', 'noopener');
            }}
          />
        </div>
      );
  }
}

export function SentAttachmentDialog({
  files,
  index,
  onNavigate,
  onClose,
}: {
  files: SentFile[];
  index: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
}) {
  const file = files[index];
  if (!file) return null;
  return (
    <SentViewer
      file={file}
      index={index}
      count={files.length}
      onNavigate={onNavigate}
      onClose={onClose}
    />
  );
}

function SentViewer({
  file,
  index,
  count,
  onNavigate,
  onClose,
}: {
  file: SentFile;
  index: number;
  count: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
}) {
  const info = fileInfo(file.card);
  // A file that is gone has nothing to download: the link would open an error page.
  const gone = useSentCheck(file).data === 'gone';
  return (
    <AttachmentViewerFrame
      title={file.attachment.filename}
      meta={`${info.typeLabel} · ${formatFileSize(file.attachment.size)}`}
      index={index}
      count={count}
      onNavigate={onNavigate}
      onClose={onClose}
      testId="sent-attachment-viewer"
      actions={gone ? null : <DownloadLink file={file} compact />}
    >
      {/* Remounts per file, so zoom, playback and a failed load never carry over. */}
      <SentBody key={file.attachment.uploadId} file={file} />
    </AttachmentViewerFrame>
  );
}
