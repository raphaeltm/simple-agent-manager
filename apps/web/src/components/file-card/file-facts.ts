/**
 * The one line of facts under a file's name: what it is, how long it is, how big it is.
 * "PDF · 17 pages · 2.4 MB", "Video · 0:40 · 6.6 MB", "Audio · 0:22 · 1.1 MB", "CSV · 4 MB".
 */
import { formatFileSize } from '../../lib/file-utils';
import type { AttachmentInfo } from './attachment-kind';

/** What a card learned by reading the file: a PDF's page count, a video's or a recording's length. */
export interface FileMedia {
  pages?: number;
  /** Seconds. */
  duration?: number;
}

/**
 * "0:07", "12:05", "1:02:03". Empty for a length the browser could not tell (live or damaged).
 * Whole seconds, rounded down as the players do, so a card and the player it opens agree.
 */
export function formatMediaDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/** The word for the type: the three kinds a card can show a length for, else the extension. */
export function fileTypeWord(info: AttachmentInfo): string {
  if (info.category === 'pdf') return 'PDF';
  if (info.category === 'video') return 'Video';
  if (info.category === 'audio') return 'Audio';
  return info.extension ? info.extension.toUpperCase() : info.typeLabel;
}

export function pluralPages(pages: number): string {
  return `${pages.toLocaleString('en-US')} ${pages === 1 ? 'page' : 'pages'}`;
}

/** Type, then pages or length when known, then size. Unknown parts are left out, never guessed. */
export function fileFacts(
  info: AttachmentInfo,
  sizeBytes: number | undefined,
  media: FileMedia = {}
): string {
  const length =
    media.pages !== undefined && media.pages > 0
      ? pluralPages(media.pages)
      : formatMediaDuration(media.duration);
  const size = sizeBytes !== undefined && sizeBytes > 0 ? formatFileSize(sizeBytes) : '';
  return [fileTypeWord(info), length, size].filter(Boolean).join(' · ');
}
