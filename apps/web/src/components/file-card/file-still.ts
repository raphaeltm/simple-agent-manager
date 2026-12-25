/**
 * What a file card may read to draw a file: where the bytes are, which kind of picture they
 * give, and the two reads that are not a plain `<img>` or `<video>` (a PDF's cover, a
 * recording's length).
 *
 * A stored file (a Library file, or a file a person sent in a chat) is read from the API, which
 * for a Library file costs a full read of the stored file per request. A picture or a PDF is downloaded whole to be drawn, so a card reads one only
 * up to `FILE_STILL_MAX_BYTES`; a video is asked for its head, up to the preview's inline
 * ceiling. The request states that ceiling (`cardReadUrl`), so the API refuses a file that has
 * grown past it since the card learned its size. A local file (the composer) costs nothing to
 * read except a PDF, which is parsed.
 */
import { useEffect, useRef, useState } from 'react';

import {
  FILE_PREVIEW_INLINE_MAX_BYTES,
  isPdfMime,
  isPreviewableImageMime,
  isVideoMime,
} from '../../lib/file-utils';
import { useRequestsHeld } from '../../lib/request-gate';
import { type AttachmentInfo, describeAttachment } from './attachment-kind';
import { type PdfCover, pdfCoverFor } from './pdf-cover';
import {
  FILE_STILL_MAX_BYTES,
  FILE_STILL_READ_TIMEOUT_MS,
  stillRetryPause,
  withStillTurn,
} from './still-queue';
import { useObjectUrl } from './useObjectUrl';

export type FileSource =
  /**
   * A stored file's read URL: a Library file's preview, or a file a person sent in a chat. Both
   * take `maxBytes` and answer 404 once the file is gone. `version` changes when the bytes do.
   */
  | { from: 'stored'; url: string; version?: string }
  /** A file the person picked, not uploaded or not read back. */
  | { from: 'local'; file: File };

/** One file as a card sees it. Without a `source` the card shows its type and facts only. */
export interface CardFile {
  /** The stored filename: with the type it decides the icon and what can be drawn. */
  name: string;
  mimeType: string;
  sizeBytes?: number;
  source?: FileSource;
}

export type StillKind = 'image' | 'video' | 'pdf' | 'audio';

export function fileInfo(file: Pick<CardFile, 'name' | 'mimeType'>): AttachmentInfo {
  return describeAttachment({ name: file.name, type: file.mimeType });
}

/**
 * What can be drawn or measured for this file, or null for the typed icon alone. Over its
 * ceiling the answer is null: large media is never read for a card.
 */
export function stillKindOf(file: CardFile): StillKind | null {
  const { source, name, mimeType } = file;
  if (!source) return null;
  const local = source.from === 'local';
  const info = fileInfo(file);
  let kind: StillKind | null = null;
  // A local SVG draws through <img>, where its scripts never run; the API does not serve one.
  if (local ? info.kind === 'image' : isPreviewableImageMime(mimeType, name)) kind = 'image';
  else if (isVideoMime(mimeType, name)) kind = 'video';
  else if (isPdfMime(mimeType, name)) kind = 'pdf';
  // Only a local recording gives its length: a stored one is not read for a card (a Library
  // read costs the API the whole file), it plays in the viewer.
  else if (local && info.category === 'audio') kind = 'audio';
  if (!kind) return null;
  const size = file.sizeBytes ?? (local ? source.file.size : undefined);
  const costsARead = !local || kind === 'pdf';
  if (!costsARead) return kind;
  // The ceiling needs the size. A picture of unknown size is shown, as it was before cards
  // read anything else (an older tool result has no size). A PDF or a video of unknown size
  // is not read: the ceiling cannot be shown to hold.
  if (size === undefined) return kind === 'image' ? kind : null;
  return size > (local ? FILE_PREVIEW_INLINE_MAX_BYTES : stillCeiling(kind)) ? null : kind;
}

/** The most a card reads of a stored file: a picture or a PDF comes whole, a video by its head. */
function stillCeiling(kind: StillKind): number {
  return kind === 'video' ? FILE_PREVIEW_INLINE_MAX_BYTES : FILE_STILL_MAX_BYTES;
}

/**
 * The URL a card reads a stored file from. It states the ceiling, which the route enforces
 * against the file as stored now (`maxBytes`, `inlinePreviewCeiling` in
 * `apps/api/src/services/file-serving-policy.ts`): the size a card was told can describe an
 * earlier version. It names the version too, so a file
 * replaced under the same id is asked for again instead of shown from the browser's memory.
 */
export function cardReadUrl(
  source: Extract<FileSource, { from: 'stored' }>,
  kind: StillKind
): string {
  const query = new URLSearchParams({ maxBytes: String(stillCeiling(kind)) });
  if (source.version) query.set('v', source.version);
  return `${source.url}${source.url.includes('?') ? '&' : '?'}${query.toString()}`;
}

/** A picture or a video frame: shown as a picture, not as a card. */
export function isVisualStill(kind: StillKind | null): kind is 'image' | 'video' {
  return kind === 'image' || kind === 'video';
}

/** The URL an `<img>` or `<video>` reads a file from: the preview URL, or a `blob:` URL. */
export function useSourceUrl(
  source: FileSource | undefined,
  kind: StillKind | null
): string | null {
  const objectUrl = useObjectUrl(source?.from === 'local' ? source.file : null);
  if (!source || !kind) return null;
  return source.from === 'stored' ? cardReadUrl(source, kind) : objectUrl;
}

/** The file is no longer there (404), as opposed to a read that failed. */
export class FileGoneError extends Error {
  constructor() {
    super('file gone');
    this.name = 'FileGoneError';
  }
}

/** The API had no room for the read just then (429), or was briefly unavailable (503). */
class BusyError extends Error {}

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  // No abort on unmount: the read is shared by every card showing this file. Only the clock
  // ends it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FILE_STILL_READ_TIMEOUT_MS);
  try {
    const response = await fetch(url, { credentials: 'include', signal: controller.signal });
    if (response.status === 404) throw new FileGoneError();
    if (response.status === 429 || response.status === 503) throw new BusyError();
    if (!response.ok) throw new Error(`preview ${response.status}`);
    return await response.arrayBuffer();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A file's bytes. A stored file is read in its turn (`still-queue.ts`); a read the API had no
 * room for is tried once more after a pause, in a new turn.
 */
async function readBytes(source: FileSource): Promise<ArrayBuffer> {
  if (source.from === 'local') return source.file.arrayBuffer();
  const url = cardReadUrl(source, 'pdf');
  try {
    return await withStillTurn(() => fetchBytes(url));
  } catch (error) {
    if (!(error instanceof BusyError)) throw error;
    await stillRetryPause();
    return withStillTurn(() => fetchBytes(url));
  }
}

/**
 * A PDF's cover once `enabled` (the card is a PDF, on screen, within the ceiling). Null while
 * it loads and when it cannot be drawn: the card keeps its typed icon. `onGone` is told when
 * the file turned out to be deleted.
 */
export function usePdfCover(
  file: CardFile,
  enabled: boolean,
  onGone?: () => void
): PdfCover | null {
  const { source, sizeBytes } = file;
  const local = source?.from === 'local' ? source.file : null;
  const remoteKey =
    source?.from === 'stored' ? `${source.url}|${source.version ?? ''}|${sizeBytes ?? ''}` : null;
  const [drawn, setDrawn] = useState<{ of: string | File; cover: PdfCover } | null>(null);
  const onGoneRef = useRef(onGone);
  useEffect(() => {
    onGoneRef.current = onGone;
  });
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const key = local ?? remoteKey;
  // The read's clock would run out while it waits at the request barrier.
  const held = useRequestsHeld();
  useEffect(() => {
    const current = sourceRef.current;
    if (!enabled || held || key === null || !current) return;
    let cancelled = false;
    pdfCoverFor(key, () => readBytes(current))
      .then((cover) => {
        if (!cancelled) setDrawn({ of: key, cover });
      })
      .catch((error: unknown) => {
        if (!cancelled && error instanceof FileGoneError) onGoneRef.current?.();
        // Anything else (not a PDF after all, a damaged file, a timeout): the icon stays.
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, held, key]);

  return drawn && drawn.of === key ? drawn.cover : null;
}

/** A local recording's length in seconds, read from its metadata; undefined until known. */
export function useAudioDuration(url: string | null): number | undefined {
  const [measured, setMeasured] = useState<{ of: string; seconds: number } | null>(null);
  useEffect(() => {
    if (!url) return;
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    const onMetadata = () => {
      if (Number.isFinite(audio.duration)) setMeasured({ of: url, seconds: audio.duration });
    };
    audio.addEventListener('loadedmetadata', onMetadata);
    audio.src = url;
    return () => {
      audio.removeEventListener('loadedmetadata', onMetadata);
      audio.removeAttribute('src');
    };
  }, [url]);
  return measured && measured.of === url ? measured.seconds : undefined;
}
