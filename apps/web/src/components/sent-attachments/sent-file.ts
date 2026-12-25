/** One file a person sent, as the cards and the viewer see it. */
import { getSentAttachmentDownloadUrl, getSentAttachmentUrl } from '../../lib/api/chat-attachments';
import {
  FILE_PREVIEW_LOAD_MAX_BYTES,
  isAudioMime,
  isPdfMime,
  isPreviewableImageMime,
  isVideoMime,
} from '../../lib/file-utils';
import type { CardFile } from '../file-card/file-still';

/** What a sent message records about each of its files (`TaskAttachment`). */
export interface SentAttachment {
  uploadId: string;
  filename: string;
  size: number;
  contentType: string;
}

/** The players the viewer has. Anything else is a download. */
export type SentViewerKind = 'image' | 'video' | 'audio' | 'pdf';

export interface SentFile {
  attachment: SentAttachment;
  /** What the card parts read; without a chat to read from, the facts alone. */
  card: CardFile;
  /** Null when the message's chat is not known: the file is listed, not opened. */
  url: string | null;
  downloadUrl: string | null;
  viewer: SentViewerKind | null;
}

/** Which player opens this file, or null for a download. The API serves exactly these kinds inline. */
export function sentViewerKind(attachment: SentAttachment): SentViewerKind | null {
  const { contentType: type, filename: name, size } = attachment;
  let kind: SentViewerKind | null = null;
  if (isPreviewableImageMime(type, name)) kind = 'image';
  else if (isVideoMime(type, name)) kind = 'video';
  else if (isAudioMime(type, name)) kind = 'audio';
  else if (isPdfMime(type, name)) kind = 'pdf';
  // The API refuses to show a file above the preview ceiling; it is still a download.
  return kind && size <= FILE_PREVIEW_LOAD_MAX_BYTES ? kind : null;
}

export function sentFile(
  projectId: string,
  sessionId: string | null,
  attachment: SentAttachment
): SentFile {
  const url = sessionId ? getSentAttachmentUrl(projectId, sessionId, attachment.uploadId) : null;
  return {
    attachment,
    card: {
      name: attachment.filename,
      mimeType: attachment.contentType,
      sizeBytes: attachment.size,
      ...(url ? { source: { from: 'stored' as const, url } } : {}),
    },
    url,
    downloadUrl: sessionId
      ? getSentAttachmentDownloadUrl(projectId, sessionId, attachment.uploadId)
      : null,
    viewer: sentViewerKind(attachment),
  };
}
