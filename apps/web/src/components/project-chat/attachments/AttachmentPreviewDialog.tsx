/**
 * Full-screen (phone) or centred (desktop) viewer for a staged composer attachment. It shows the
 * local file, so it works before, during and after upload, and for files that failed or were too
 * large to upload.
 */
import { AlertTriangle, Trash2 } from 'lucide-react';

import { formatFileSize } from '../../../lib/file-utils';
import type { AttachmentInfo } from '../../file-card/attachment-kind';
import { useObjectUrl } from '../../file-card/useObjectUrl';
import { AttachmentViewerFrame } from '../../shared-file-viewer/AttachmentViewerFrame';
import { ImageViewer } from '../../shared-file-viewer/ImageViewer';
import { VideoViewer } from '../../shared-file-viewer/VideoViewer';
import type { ProjectChatComposerAttachment } from '../ProjectChatComposer';
import { AttachmentPreviewFallback } from './AttachmentPreviewFallback';
import { AttachmentTextPreview } from './AttachmentTextPreview';
import { textMeta, useAttachmentInfo } from './useLocalFilePreview';

/** Stable stand-in while the composer closes a viewer whose attachment just went away. */
const EMPTY_FILE = new File([], '');

/**
 * The shared image viewer (Fit / 1:1, pinch and pan) over a local `blob:` URL. No `fileSize`:
 * its "large image, click to load" tiers guard network reads, and this file is already local.
 */
function LocalImage({ file, info }: { file: File; info: AttachmentInfo }) {
  const url = useObjectUrl(file);
  if (!url) return null;
  return (
    <ImageViewer
      src={url}
      fileName={file.name}
      errorFallback={
        <AttachmentPreviewFallback
          info={info}
          title="This image can't be shown in the browser"
          body="It may be a format your browser doesn't decode, or the file is damaged. It is still sent to the agent as-is."
        />
      }
    />
  );
}

function LocalVideo({ file, info }: { file: File; info: AttachmentInfo }) {
  const url = useObjectUrl(file);
  if (!url) return null;
  return (
    <div className="min-h-0 flex-1 bg-black">
      <VideoViewer
        src={url}
        filename={file.name}
        fallback={
          <AttachmentPreviewFallback
            info={info}
            title="This video can't play in your browser"
            body="It is still sent to the agent as-is."
          />
        }
      />
    </div>
  );
}

export interface AttachmentPreviewDialogProps {
  attachments: ProjectChatComposerAttachment[];
  index: number;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onRemove?: (index: number) => void;
  /** Moves a whole paste back into the message box and drops the attachment. */
  onMoveToMessage?: (index: number, text: string) => void;
}

export function AttachmentPreviewDialog({
  attachments,
  index,
  onClose,
  onNavigate,
  onRemove,
  onMoveToMessage,
}: AttachmentPreviewDialogProps) {
  const attachment = attachments[index];
  const count = attachments.length;
  const { info, stats } = useAttachmentInfo(attachment?.file ?? EMPTY_FILE);

  if (!attachment) return null;
  const { file } = attachment;
  const size = formatFileSize(file.size);
  const meta = `${info.typeLabel} · ${info.kind === 'text' ? textMeta(stats, size) : size}`;

  const remove = () => {
    if (!onRemove) return;
    onRemove(index);
    // Stay in the viewer on the neighbour, like a photo gallery; close after the last one.
    if (count === 1) onClose();
    else onNavigate(index < count - 1 ? index : index - 1);
  };

  // Remounts the body when the shown file changes, including when a removal shifts the next
  // file into this index, so per-file state (zoom, decode failure, wrap) never carries over.
  const bodyKey = attachment.id ?? `${index}:${file.name}:${file.size}:${file.lastModified}`;
  let body;
  if (info.kind === 'image') {
    body = (
      <div className="flex min-h-0 flex-1 flex-col">
        <LocalImage key={bodyKey} file={file} info={info} />
      </div>
    );
  } else if (info.kind === 'video') {
    body = <LocalVideo key={bodyKey} file={file} info={info} />;
  } else if (info.kind === 'text') {
    body = (
      <AttachmentTextPreview
        key={bodyKey}
        file={file}
        info={info}
        stats={stats}
        onMoveToMessage={onMoveToMessage ? (text) => onMoveToMessage(index, text) : undefined}
      />
    );
  } else {
    body = (
      <AttachmentPreviewFallback
        info={info}
        title={info.typeLabel}
        body={`There's no preview for this type. It is sent to the agent as ${file.name} (${size}).`}
      />
    );
  }

  return (
    <AttachmentViewerFrame
      title={info.displayName}
      titleTooltip={file.name}
      meta={meta}
      index={index}
      count={count}
      onNavigate={onNavigate}
      onClose={onClose}
      actions={
        onRemove && (
          <button
            type="button"
            onClick={remove}
            aria-label={`Remove ${info.displayName}`}
            className="flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--sam-radius-control)] border-0 bg-transparent px-2.5 text-[13px] text-[var(--sam-status-danger-fg)] hover:bg-[var(--sam-status-danger-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            <Trash2 size={15} aria-hidden="true" />
            <span className="hidden sm:inline">Remove</span>
          </button>
        )
      }
      notice={
        <>
          {attachment.status === 'error' && (
            <div
              role="alert"
              className="flex shrink-0 items-center gap-2 bg-[var(--sam-status-danger-bg)] px-4 py-2 text-xs text-[var(--sam-status-danger-fg)]"
            >
              <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {(attachment.error ?? 'Upload failed').replace(/\.$/, '')}. Remove it to send your
                message.
              </span>
            </div>
          )}
          {(attachment.status === 'uploading' || attachment.status === 'pending') && (
            <div className="shrink-0 px-4 py-2 text-xs text-fg-muted">
              Uploading… {attachment.progress}%
            </div>
          )}
        </>
      }
    >
      {body}
    </AttachmentViewerFrame>
  );
}
