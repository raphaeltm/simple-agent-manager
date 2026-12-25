/** One file a person sent, as the cards and the viewer see it. */
import type { TaskAttachment } from '@simple-agent-manager/shared';

import { getSentAttachmentDownloadUrl, getSentAttachmentUrl } from '../../lib/api/chat-attachments';
import { FILE_PREVIEW_LOAD_MAX_BYTES } from '../../lib/file-utils';
import type { CardFile } from '../file-card/file-still';
import { previewKindOf } from '../library/FilePreviewContent';

/** The players the viewer has. Anything else is a download. */
export type SentViewerKind = 'image' | 'video' | 'audio' | 'pdf';

export interface SentFile {
  attachment: TaskAttachment;
  /** What the card parts read; without a chat to read from, the facts alone. */
  card: CardFile;
  /** Null when the message's chat is not known: the file is listed, not opened. */
  url: string | null;
  downloadUrl: string | null;
  viewer: SentViewerKind | null;
}

/** Which player opens this file, or null for a download. The API serves exactly these kinds inline. */
export function sentViewerKind(attachment: TaskAttachment): SentViewerKind | null {
  // The Library's own reading of a type and a name. It also opens pages and Markdown, which a
  // sent file never does.
  const kind = previewKindOf({ mimeType: attachment.contentType, filename: attachment.filename });
  if (kind === 'markdown' || kind === 'html' || kind === 'none') return null;
  // The API refuses to show a file above the preview ceiling; it is still a download.
  return attachment.size <= FILE_PREVIEW_LOAD_MAX_BYTES ? kind : null;
}

export function sentFile(
  projectId: string,
  sessionId: string | null,
  attachment: TaskAttachment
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
