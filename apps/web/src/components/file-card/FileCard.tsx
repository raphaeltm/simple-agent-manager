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

import type { AttachmentInfo } from './attachment-kind';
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
import { useStillRead } from './still-queue';
import { useInView } from './useInView';

/** How wide a card, or a grid of pictures, may be in a column of text. */
export const FILE_CARD_WIDTH = 'max-w-[440px]';

/**
 * The small card of a file beside a message: above the message box before it is sent, under
 * the message after. One box, so a file looks the same on both sides of sending.
 */
export const FILE_CARD_BOX = 'flex h-14 w-[212px] items-center gap-2.5 py-0 pl-2 pr-3';

/** Where in a video the frame is taken: just past the start, so a fade-in is not all black. */
const POSTER_TIME = '#t=0.1';

function VideoFrame({
  url,
  className,
  onDuration,
  onFrame,
  onError,
}: {
  url: string;
  className: string;
  onDuration: (seconds: number) => void;
  /** The frame is there to show: nothing more is needed from the file. */
  onFrame: () => void;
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
      onLoadedData={onFrame}
      onError={onError}
    />
  );
}

function PlayMark({
  duration,
  small = false,
  lengthId,
}: {
  duration?: number;
  small?: boolean;
  lengthId?: string;
}) {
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
          id={lengthId}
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
  lengthId,
}: {
  file: CardFile;
  alt: string;
  shape?: 'natural' | 'grid';
  onFailed?: () => void;
  /** An id for the video's length, so the control around the tile can be described by it. */
  lengthId?: string;
}) {
  const kind = stillKindOf(file);
  const url = useSourceUrl(file.source, kind);
  const [ref, inView] = useInView<HTMLSpanElement>();
  const [duration, setDuration] = useState<number | undefined>(undefined);
  const visual = isVisualStill(kind);
  const read = useStillRead(inView && visual, file.source?.from === 'stored', onFailed);
  if (!visual) return null;
  const grid = shape === 'grid';
  // A picture alone takes its own shape once it has loaded. A video's shape is not known until
  // its head is read, and a small recording would be a stamp under its play mark: it gets a
  // 16:9 box from the start, so nothing moves when the frame arrives.
  const framed = !grid && kind === 'video';
  let box = 'inline-block max-w-full min-h-11 min-w-11 align-top';
  let media = 'block max-h-[210px] w-auto max-w-full object-contain';
  if (grid) {
    box = 'block aspect-[4/3] w-full';
    // A screenshot's text starts at its top left: the crop keeps that corner.
    media = 'h-full w-full object-cover object-left-top';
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
      {read.show && url && kind === 'image' && (
        <img
          key={read.attempt}
          src={url}
          alt={alt}
          draggable={false}
          decoding="async"
          onLoad={read.settled}
          onError={read.failed}
          className={media}
        />
      )}
      {read.show && url && kind === 'video' && (
        <>
          <VideoFrame
            key={read.attempt}
            url={url}
            className={media}
            onDuration={setDuration}
            onFrame={read.settled}
            onError={read.failed}
          />
          <span className="sr-only">{alt}</span>
        </>
      )}
      {kind === 'video' && <PlayMark duration={duration} lengthId={lengthId} />}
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
  const url = useSourceUrl(active ? file.source : undefined, kind);
  const cover = usePdfCover(file, active && kind === 'pdf', onGone);
  const audioSeconds = useAudioDuration(active && kind === 'audio' ? url : null);
  const [videoSeconds, setVideoSeconds] = useState<number | undefined>(undefined);
  // What would not draw, by the URL it was read from: a replaced file is tried afresh.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = url !== null && failedUrl === url;
  const turn = useStillRead(active && isVisualStill(kind), file.source?.from === 'stored', () =>
    setFailedUrl(url)
  );

  const pages = cover?.pages;
  const duration = kind === 'video' ? videoSeconds : audioSeconds;
  const onMediaRef = useRef(onMedia);
  useEffect(() => {
    onMediaRef.current = onMedia;
  });
  // Nothing is said until something is known. After that every change is, unknown included:
  // a file replaced by another kind must not keep the pages or length of the one before.
  const told = useRef(false);
  useEffect(() => {
    if (pages === undefined && duration === undefined && !told.current) return;
    told.current = true;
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
    } else if (kind === 'image' && url && turn.show) {
      picture = (
        <img
          key={turn.attempt}
          src={url}
          alt=""
          draggable={false}
          decoding="async"
          onLoad={turn.settled}
          onError={turn.failed}
          className="h-full w-full object-cover"
        />
      );
    } else if (kind === 'video' && url && turn.show) {
      picture = (
        <>
          <VideoFrame
            key={turn.attempt}
            url={url}
            className="h-full w-full object-cover"
            onDuration={setVideoSeconds}
            onFrame={turn.settled}
            onError={turn.failed}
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
        {/* On a narrow card the facts go under the lead, so neither is squeezed out. */}
        <div
          id={factsId}
          className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-fg-muted"
        >
          {lead && (
            <span className="flex max-w-full min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate">{lead}</span>
              <span aria-hidden="true">·</span>
            </span>
          )}
          <span className="max-w-full min-w-0 truncate" data-testid="file-facts">
            {fileFacts(info, file.sizeBytes, media)}
          </span>
        </div>
        {caption && (
          <div
            id={captionId}
            className="max-w-full text-xs text-fg-secondary [overflow-wrap:anywhere]"
          >
            {caption}
          </div>
        )}
      </div>
    </div>
  );
}
