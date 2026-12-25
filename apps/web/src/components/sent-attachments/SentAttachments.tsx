/**
 * The files a person sent with a message, under that message in the chat and under their reply
 * in the inbox. They look as they did above the message box: a picture as a square thumbnail,
 * anything else as a card with its thumb (a PDF's cover, a video frame or a typed icon), its
 * name and its facts. Pictures come first, so they form one row of thumbnails instead of
 * breaking up the cards. A tap opens the file again (`SentAttachmentDialog`), which pages in
 * the order shown. In the chat the viewer belongs to `SentAttachmentViewerHost`, above the
 * list, so it stays open when this message's row is no longer drawn.
 *
 * The bytes come from the copy kept when the message was sent
 * (`apps/api/src/services/chat-attachments.ts`), read with the reader's own access.
 */
import type { TaskAttachment } from '@simple-agent-manager/shared';
import { useMemo, useState } from 'react';

import { fileFacts, type FileMedia } from '../file-card/file-facts';
import { fileInfo, stillKindOf } from '../file-card/file-still';
import { FILE_CARD_BOX, FileThumb } from '../file-card/FileCard';
import { GALLERY_LANDING, useFileGalleryItem } from '../library/file-gallery';
import { type SentPreviewRequest, useLibraryPreview } from '../library/library-preview-context';
import { type SentFile, sentFile } from './sent-file';
import { SentAttachmentDialog } from './SentAttachmentDialog';
import { useSentAttachmentViewerHost } from './SentAttachmentViewerHost';

const TRIGGER =
  'relative overflow-hidden rounded-[10px] border border-[var(--sam-hairline)] bg-[var(--sam-form-bg)] p-0 text-left';
const OPENS =
  'cursor-pointer hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

function SentItem({
  file,
  request,
  onOpen,
}: {
  file: SentFile;
  /** How a gallery around it opens and pages to this file. */
  request: SentPreviewRequest;
  onOpen: (() => void) | null;
}) {
  const openInGallery = useLibraryPreview();
  const { ref, galleryItemId } = useFileGalleryItem<HTMLButtonElement>(request, onOpen !== null);
  const [media, setMedia] = useState<FileMedia>({});
  const info = useMemo(() => fileInfo(file.card), [file.card]);
  const { filename } = file.attachment;
  const picture = stillKindOf(file.card) === 'image';
  const facts = fileFacts(info, file.attachment.size, media);
  const content = picture ? (
    <FileThumb file={file.card} size="fill" info={info} />
  ) : (
    <>
      <FileThumb file={file.card} size="sm" info={info} onMedia={setMedia} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[13px] font-medium text-fg-primary">{filename}</span>
        <span className="truncate text-[11px] text-fg-muted" data-testid="file-facts">
          {facts}
        </span>
      </span>
    </>
  );
  const box = picture ? 'block h-14 w-14' : `${FILE_CARD_BOX} max-w-full`;
  if (!onOpen) {
    return (
      <div className={`${TRIGGER} ${box}`} title={filename} data-testid="sent-attachment">
        {content}
        {picture && <span className="sr-only">{filename}</span>}
      </div>
    );
  }
  return (
    <button
      ref={ref}
      type="button"
      onClick={() =>
        galleryItemId && openInGallery ? openInGallery({ ...request, galleryItemId }) : onOpen()
      }
      aria-haspopup="dialog"
      aria-label={`Open ${filename}, ${facts}`}
      title={filename}
      data-testid="sent-attachment"
      className={`${TRIGGER} ${OPENS} ${GALLERY_LANDING} ${box}`}
    >
      {content}
    </button>
  );
}

export function SentAttachments({
  projectId,
  sessionId,
  attachments,
  align = 'end',
  label = 'Files sent with this message',
}: {
  projectId: string;
  /** The chat the message was sent in: the files are kept under it. */
  sessionId: string | null;
  attachments: readonly TaskAttachment[];
  align?: 'start' | 'end';
  label?: string;
}) {
  const host = useSentAttachmentViewerHost();
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const files = useMemo(() => {
    const all = attachments.map((attachment) => sentFile(projectId, sessionId, attachment));
    const isPicture = (file: SentFile) => stillKindOf(file.card) === 'image';
    return [...all.filter(isPicture), ...all.filter((file) => !isPicture(file))];
  }, [projectId, sessionId, attachments]);
  if (files.length === 0) return null;
  return (
    <>
      <ul
        aria-label={label}
        data-testid="sent-attachments"
        className={`m-0 flex max-w-full min-w-0 list-none flex-wrap gap-2 p-0 ${
          align === 'end' ? 'justify-end' : 'justify-start'
        }`}
      >
        {files.map((file, index) => (
          <li key={file.attachment.uploadId} className="max-w-full min-w-0">
            <SentItem
              file={file}
              request={{ projectId, sessionId: sessionId ?? '', attachment: file.attachment }}
              onOpen={file.url ? () => (host ? host(files, index) : setOpenIndex(index)) : null}
            />
          </li>
        ))}
      </ul>
      {openIndex !== null && (
        <SentAttachmentDialog
          files={files}
          index={openIndex}
          onNavigate={setOpenIndex}
          onClose={() => setOpenIndex(null)}
        />
      )}
    </>
  );
}
