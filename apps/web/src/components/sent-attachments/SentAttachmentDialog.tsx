/**
 * The viewer for a file a person sent: the picture, the video, the recording or the PDF, read
 * back from the chat it was sent in; any other kind as a download. It asks first whether the
 * file is still kept, so a file that is gone says so instead of showing a broken player.
 */
import { Button, Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import type { ReactNode } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { checkSentAttachment } from '../../lib/api/chat-attachments';
import { formatFileSize } from '../../lib/file-utils';
import { SENT_ATTACHMENT_CHECK_STALE_TIME_MS } from '../../lib/query-stale-times';
import { fileInfo } from '../file-card/file-still';
import { PdfPreview } from '../library/FilePreviewContent';
import { AttachmentPreviewFallback } from '../project-chat/attachments/AttachmentPreviewFallback';
import { AttachmentViewerFrame } from '../shared-file-viewer/AttachmentViewerFrame';
import { AudioViewer } from '../shared-file-viewer/AudioViewer';
import { ImageViewer } from '../shared-file-viewer/ImageViewer';
import { VideoViewer } from '../shared-file-viewer/VideoViewer';
import type { SentFile } from './sent-file';

const DOWNLOAD_LINK =
  'sam-raised inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-[var(--sam-radius-control)] px-3 text-[13px] font-medium text-fg-primary no-underline hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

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
    staleTime: SENT_ATTACHMENT_CHECK_STALE_TIME_MS,
  });
}

/** The check failed and there is no earlier answer to go on. */
function checkFailed(check: ReturnType<typeof useSentCheck>): boolean {
  return check.isError && check.data === undefined;
}

/**
 * Whether the body offers the download itself, as the one thing to do: a file with no player,
 * one the API will only hand over as a download, or one that could not be checked. The header
 * then leaves its own link out, so a screen never shows two.
 */
function bodyOffersDownload(file: SentFile, check: ReturnType<typeof useSentCheck>): boolean {
  return file.viewer === null || check.data === 'download' || checkFailed(check);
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
        body="This file is not kept any more."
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
  if (checkFailed(check)) {
    return (
      <AttachmentPreviewFallback
        info={info}
        title="This file could not be loaded"
        body="Check your connection and try again, or download it."
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              variant="raised"
              className="min-h-11"
              loading={check.isFetching}
              onClick={() => void check.refetch()}
            >
              Try again
            </Button>
            {download}
          </div>
        }
      />
    );
  }
  // A player that fails leaves the download to the header, which is still showing it.
  const cannotShow = (title: string, action?: ReactNode) => (
    <AttachmentPreviewFallback
      info={info}
      title={title}
      body="Download it to open it."
      action={action}
    />
  );
  if (check.data === 'download' || viewer === null) {
    return cannotShow(
      viewer === null ? 'No preview for this file type' : "This file can't be shown here",
      download
    );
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

/** One sent file with its place among the files it can be paged to. */
export function SentViewer({
  file,
  index,
  count,
  onNavigate,
  wrap,
  onClose,
}: {
  file: SentFile;
  index: number;
  count: number;
  onNavigate: (index: number) => void;
  wrap?: boolean;
  onClose: () => void;
}) {
  const info = fileInfo(file.card);
  const check = useSentCheck(file);
  // A file that is gone has nothing to download: the link would open an error page.
  const noHeaderDownload = check.data === 'gone' || bodyOffersDownload(file, check);
  return (
    <AttachmentViewerFrame
      title={file.attachment.filename}
      meta={`${info.typeLabel} · ${formatFileSize(file.attachment.size)}`}
      index={index}
      count={count}
      onNavigate={onNavigate}
      wrap={wrap}
      onClose={onClose}
      testId="sent-attachment-viewer"
      actions={noHeaderDownload ? null : <DownloadLink file={file} compact />}
    >
      {/* Remounts per file, so zoom, playback and a failed load never carry over. */}
      <SentBody key={file.attachment.uploadId} file={file} />
    </AttachmentViewerFrame>
  );
}
