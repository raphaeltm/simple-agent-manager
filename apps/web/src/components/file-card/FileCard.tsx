/**
 * The parts every file card is built from, in the inbox, in the chat and in the composer:
 *
 *   FileStillTile   a picture, or a video frame with a play mark and its length
 *   FileThumb       the small square beside a name: a PDF's cover, a thumbnail, or a typed icon
 *   FileSummaryRow  the thumb, the name on up to two lines, then one line of facts
 *
 * They are presentational. The caller owns the surface around them and what a tap does (open
 * the Library preview, open the composer's preview), and says where the bytes are. A part reads
 * a file only once it is on screen, and never above the inline ceiling (`stillKindOf`).
 */
import { Play } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import type { AttachmentInfo } from '../project-chat/attachments/attachment-kind';
import { fileFacts, type FileMedia, formatMediaDuration } from './file-facts';
import {
  type CardFile,
  fileInfo,
  isVisualStill,
  stillKindOf,
  useAudioDuration,
  usePdfCover,
  useSourceUrl,
} from './file-still';
import { useInView } from './useInView';

/** Where in a video the frame is taken: just past the start, so a fade-in is not all black. */
const POSTER_TIME = '#t=0.1';

function VideoFrame({
  url,
  className,
  onDuration,
  onError,
}: {
  url: string;
  className: string;
  onDuration: (seconds: number) => void;
  onError: () => void;
}) {
  return (
    // A frame, not a player: no controls, never focused, hidden from assistive technology
    // (the control around it names the file). `preload="metadata"` asks for the head of the
    // file only; the Library preview opens the full video.
    // eslint-disable-next-line jsx-a11y/media-has-caption -- no playback happens here.
    <video
      src={`${url}${POSTER_TIME}`}
      muted
      playsInline
      preload="metadata"
      tabIndex={-1}
      aria-hidden="true"
      disablePictureInPicture
      data-testid="file-video-frame"
      className={className}
      onLoadedMetadata={(event) => onDuration(event.currentTarget.duration)}
      onError={onError}
    />
  );
}

function PlayMark({ duration, small = false }: { duration?: number; small?: boolean }) {
  const length = formatMediaDuration(duration);
  return (
    <>
      <span className="pointer-events-none absolute inset-0 grid place-items-center">
        <span
          className={`grid place-items-center rounded-full bg-[var(--sam-media-mark-bg)] text-[var(--sam-media-mark-fg)] ${small ? 'h-5 w-5' : 'h-11 w-11'}`}
        >
          <Play size={small ? 10 : 20} fill="currentColor" aria-hidden="true" className="ml-0.5" />
        </span>
      </span>
      {!small && length && (
        <span
          data-testid="file-video-length"
          className="pointer-events-none absolute right-1.5 bottom-1.5 rounded-md bg-[var(--sam-media-mark-bg)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--sam-media-mark-fg)]"
        >
          {length}
        </span>
      )}
    </>
  );
}

/**
 * A picture or a video frame, at the picture's own shape (`natural`, capped in height so a
 * phone screenshot is not stretched across the column) or cropped to a cell of a grid.
 * Renders nothing for a file that is not a picture or a video; `onFailed` tells the caller the
 * bytes would not draw, so it can show the summary row instead.
 */
export function FileStillTile({
  file,
  alt,
  shape = 'natural',
  onFailed,
}: {
  file: CardFile;
  alt: string;
  shape?: 'natural' | 'grid';
  onFailed?: () => void;
}) {
  const kind = stillKindOf(file);
  const url = useSourceUrl(file.source);
  const [ref, inView] = useInView<HTMLSpanElement>();
  const [duration, setDuration] = useState<number | undefined>(undefined);
  if (!isVisualStill(kind)) return null;
  const grid = shape === 'grid';
  // A picture alone takes its own shape once it has loaded. A video's shape is not known until
  // its head is read, and a small recording would be a stamp under its play mark: it gets a
  // 16:9 box from the start, so nothing moves when the frame arrives.
  const framed = !grid && kind === 'video';
  let box = 'inline-block max-w-full min-h-11 min-w-11 align-top';
  let media = 'block max-h-[210px] w-auto max-w-full object-contain';
  if (grid) {
    box = 'block aspect-[4/3] w-full';
    media = 'h-full w-full object-cover object-top';
  } else if (framed) {
    box = 'block aspect-video w-[320px] max-w-full';
    media = 'h-full w-full object-contain';
  }
  return (
    <span
      ref={ref}
      data-testid="file-still-tile"
      data-still={kind}
      className={`relative overflow-hidden rounded-xl border border-[var(--sam-hairline)] bg-[var(--sam-media-well)] ${box}`}
    >
      {inView && url && kind === 'image' && (
        <img
          src={url}
          alt={alt}
          draggable={false}
          loading="lazy"
          decoding="async"
          onError={onFailed}
          className={media}
        />
      )}
      {inView && url && kind === 'video' && (
        <>
          <VideoFrame
            url={url}
            className={media}
            onDuration={setDuration}
            onError={() => onFailed?.()}
          />
          <span className="sr-only">{alt}</span>
        </>
      )}
      {kind === 'video' && <PlayMark duration={duration} />}
    </span>
  );
}

const THUMB_BOX = {
  /** A row in a list of files, and the composer's cards. */
  sm: 'h-10 w-10',
  /** A card in a conversation. A cover keeps a page's shape. */
  md: 'h-11 w-11',
  /** Fills the box the caller made (the composer's square picture). */
  fill: 'h-full w-full',
} as const;

/**
 * The square beside a file's name. `read={false}` never touches the file: the typed icon only
 * (a list of many files). `onMedia` reports what reading the file told: pages, or a length.
 */
export function FileThumb({
  file,
  size = 'md',
  read = true,
  info: givenInfo,
  onMedia,
  onGone,
}: {
  file: CardFile;
  size?: keyof typeof THUMB_BOX;
  read?: boolean;
  /** What the caller already worked out about the file (the composer reads a file's head). */
  info?: AttachmentInfo;
  onMedia?: (media: FileMedia) => void;
  onGone?: () => void;
}) {
  const { name: fileName, mimeType } = file;
  const ownInfo = useMemo(() => fileInfo({ name: fileName, mimeType }), [fileName, mimeType]);
  const info = givenInfo ?? ownInfo;
  const kind = read ? stillKindOf(file) : null;
  const [ref, inView] = useInView<HTMLSpanElement>();
  const active = kind !== null && inView;
  const url = useSourceUrl(active ? file.source : undefined);
  const cover = usePdfCover(file, active && kind === 'pdf', onGone);
  const audioSeconds = useAudioDuration(active && kind === 'audio' ? url : null);
  const [videoSeconds, setVideoSeconds] = useState<number | undefined>(undefined);
  const [failed, setFailed] = useState(false);

  const pages = cover?.pages;
  const duration = kind === 'video' ? videoSeconds : audioSeconds;
  const onMediaRef = useRef(onMedia);
  useEffect(() => {
    onMediaRef.current = onMedia;
  });
  useEffect(() => {
    if (pages === undefined && duration === undefined) return;
    onMediaRef.current?.({ pages, duration });
  }, [pages, duration]);

  let picture: ReactNode = null;
  if (active && !failed) {
    if (kind === 'pdf' && cover) {
      picture = (
        <img
          src={cover.url}
          alt=""
          data-testid="file-pdf-cover"
          className="h-full w-full object-cover object-top"
        />
      );
    } else if (kind === 'image' && url) {
      picture = (
        <img
          src={url}
          alt=""
          draggable={false}
          decoding="async"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      );
    } else if (kind === 'video' && url) {
      picture = (
        <>
          <VideoFrame
            url={url}
            className="h-full w-full object-cover"
            onDuration={setVideoSeconds}
            onError={() => setFailed(true)}
          />
          <PlayMark small />
        </>
      );
    }
  }

  // A cover is a page, taller than wide; everything else is square.
  const box = picture && kind === 'pdf' && size === 'md' ? 'h-14 w-11' : THUMB_BOX[size];
  const Icon = info.Icon;
  return (
    <span
      ref={ref}
      data-testid="file-thumb"
      data-still={picture ? kind : 'icon'}
      className={`relative flex shrink-0 flex-col items-center justify-center overflow-hidden rounded-[8px] ${box} ${
        picture ? 'border border-[var(--sam-hairline)]' : 'bg-[var(--sam-hairline)]'
      }`}
      style={picture ? undefined : { color: info.tone }}
    >
      {picture ?? (
        <>
          <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
          <span className="max-w-full truncate px-0.5 text-[8px] leading-none font-bold tracking-wide">
            {info.badge}
          </span>
        </>
      )}
    </span>
  );
}

/**
 * A file as a row: thumb, name, facts. `title` is what the card is called when that is not the
 * filename (a label someone gave the file); `lead` goes before the facts (what happened to the
 * file, or its filename under a given title).
 */
export function FileSummaryRow({
  file,
  title,
  lead,
  caption,
  size = 'md',
  read = true,
  wrapName = true,
  onGone,
  factsId,
  captionId,
}: {
  file: CardFile;
  title?: string;
  lead?: string;
  caption?: string;
  size?: 'sm' | 'md';
  read?: boolean;
  /** Let a long name run to a second line instead of cutting it at one. */
  wrapName?: boolean;
  onGone?: () => void;
  /** Ids for the facts line and the caption, so the control around the row can be described by them. */
  factsId?: string;
  captionId?: string;
}) {
  const [media, setMedia] = useState<FileMedia>({});
  const { name: fileName, mimeType } = file;
  const info = useMemo(() => fileInfo({ name: fileName, mimeType }), [fileName, mimeType]);
  const name = title ?? (fileName || 'Document');
  return (
    <div className="flex min-w-0 items-center gap-3" data-testid="file-summary-row">
      <FileThumb file={file} size={size} read={read} onMedia={setMedia} onGone={onGone} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div
          className={`text-sm leading-snug font-medium text-fg-primary ${
            wrapName ? 'line-clamp-2 [overflow-wrap:anywhere]' : 'truncate'
          }`}
          title={name}
        >
          {name}
        </div>
        <div id={factsId} className="flex min-w-0 items-center gap-1.5 text-xs text-fg-muted">
          {lead && (
            <>
              <span className="min-w-0 truncate">{lead}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span className="shrink-0" data-testid="file-facts">
            {fileFacts(info, file.sizeBytes, media)}
          </span>
        </div>
        {caption && (
          <div id={captionId} className="text-xs break-words text-fg-secondary">
            {caption}
          </div>
        )}
      </div>
    </div>
  );
}
