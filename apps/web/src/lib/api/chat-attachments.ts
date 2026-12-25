/**
 * Files a person sent in a chat, read back from the API (`apps/api/src/routes/chat-attachments.ts`).
 * The URL serves pictures, video, sound and PDFs inline; `?download=1` serves any kept file.
 */
import { API_URL } from './client';

/** The URL a sent attachment is read from. Takes `maxBytes`, answers byte ranges and 404 once gone. */
export function getSentAttachmentUrl(
  projectId: string,
  sessionId: string,
  uploadId: string
): string {
  return `${API_URL}/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(uploadId)}`;
}

export function getSentAttachmentDownloadUrl(
  projectId: string,
  sessionId: string,
  uploadId: string
): string {
  return `${getSentAttachmentUrl(projectId, sessionId, uploadId)}?download=1`;
}

/** `shown`: it can be shown in place. `download`: it is kept but only as a download. `gone`: not kept. */
export type SentAttachmentState = 'shown' | 'download' | 'gone';

/**
 * Ask whether a sent attachment is still kept, and whether the API will show it in place, without
 * reading it. `inline` is false for a kind the viewer has no player for: only its presence is asked.
 */
export async function checkSentAttachment(
  url: string,
  downloadUrl: string,
  inline: boolean
): Promise<SentAttachmentState> {
  const response = await fetch(inline ? url : downloadUrl, {
    method: 'HEAD',
    credentials: 'include',
  });
  if (response.status === 404) return 'gone';
  // Too large to show in place, or not what its name says (a file named .pdf that is not one).
  if (inline && response.status === 400) return 'download';
  if (!response.ok) throw new Error(`attachment ${response.status}`);
  return inline ? 'shown' : 'download';
}
