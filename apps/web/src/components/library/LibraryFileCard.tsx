/**
 * A Library file shown in place, wherever one is referenced: attached to an inbox item or a
 * response, listed in "Files in this item", or placed in the text of a message. A picture or a
 * video is shown as a picture; anything else is a card. A tap opens the Library preview.
 */
import { useQuery } from '@tanstack/react-query';
import { FileWarning } from 'lucide-react';
import { type FC, useId, useRef, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { isVisualStill, stillKindOf } from '../file-card/file-still';
import { FILE_CARD_WIDTH, FileStillTile, FileSummaryRow } from '../file-card/FileCard';
import { GALLERY_LANDING, useFileGalleryItem } from './file-gallery';
import { libraryCardFile, libraryFileFactsQuery, refusalStatus } from './library-card-file';
import { LibraryFileLink } from './LibraryFileLink';

/**
 * The referenced file cannot be shown: its name, and why. `gone` (the default) is a deleted
 * file; `forbidden` is one the reader's access does not reach, which may still exist.
 */
export const LibraryFileTombstone: FC<{
  fileName?: string;
  className?: string;
  reason?: 'gone' | 'forbidden';
}> = ({ fileName, className = '', reason = 'gone' }) => (
  <div
    className={`flex items-center gap-2.5 ${className}`}
    role="note"
    aria-label={
      reason === 'forbidden' ? 'Document not available to you' : 'Document no longer available'
    }
  >
    <FileWarning size={18} className="text-fg-muted shrink-0" aria-hidden="true" />
    <div className="min-w-0">
      <div className="text-sm text-fg-primary truncate">{fileName ?? 'Document'}</div>
      <div className="text-xs text-fg-muted">
        {reason === 'forbidden' ? 'Not available to you' : 'No longer in the library'}
      </div>
    </div>
  </div>
);

// The ring is drawn inside the card: a card sits flush in a column that clips what leaves it,
// and a ring outside would lose its edges there.
const FOCUS =
  'cursor-pointer hover:brightness-110 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring';

const CARD = `sam-raised block w-full ${FILE_CARD_WIDTH} min-w-0 rounded-xl px-3 py-2.5 text-left no-underline`;

/**
 * One Library file. A picture or a video is shown as a picture (a frame with a play mark and
 * its length for a video); anything else is a card: a PDF's cover or a typed icon, what the
 * file was called by whoever referenced it, its own name, type and size. The facts are read
 * with the reader's access; a file that is gone, or not theirs to see, says which. Any other
 * failure leaves the card a working link to the file.
 */
export function LibraryFileCard({
  projectId,
  fileId,
  label,
  showLabel = false,
  caption,
  compact = false,
  shape = 'natural',
  onOpen,
  onStillFailed,
  testId = 'library-file',
}: {
  projectId: string;
  fileId: string;
  /** What the person or agent referencing the file called it. */
  label?: string | null;
  /** Show the label under a picture, as its caption (a picture placed in text). */
  showLabel?: boolean;
  /** A line under the facts: where the file is in the conversation ("Files in this item"). */
  caption?: string;
  /** A row in a list of files: the full width, and nothing read from the file for each row. */
  compact?: boolean;
  /** `grid` crops a picture to a cell shared with its neighbours; a card takes the full row. */
  shape?: 'natural' | 'grid';
  /** Called when the reader opens the file, before its preview shows. */
  onOpen?: () => void;
  /** The file's picture would not draw, so it is a card now: a grid can give it the full row. */
  onStillFailed?: () => void;
  /** Prefix of the test ids: `<testId>-card`, `<testId>-tile`, `<testId>-card-unavailable`. */
  testId?: string;
}) {
  const queryScope = useQueryScope();
  const factsId = useId();
  const captionId = useId();
  const lengthId = useId();
  // The version whose picture would not draw. A file replaced since is tried afresh.
  const [failedVersion, setFailedVersion] = useState<string | null>(null);
  const askedAgain = useRef(false);
  const query = useQuery(libraryFileFactsQuery(queryScope, projectId, fileId));
  const given = label?.trim() || null;
  const meta = query.data;
  const filename = meta?.filename ?? given ?? undefined;
  // A refusal counts even over facts read earlier: a file deleted since must not stay a live card.
  const refused = refusalStatus(query.error);
  const gallery = useFileGalleryItem<HTMLAnchorElement>(
    { projectId, fileId, filename },
    refused === null
  );
  const row = shape === 'grid' ? 'col-span-2' : '';
  const card = `${CARD} ${compact ? 'max-w-none' : ''} ${row}`;
  if (refused !== null)
    return (
      <div data-testid={`${testId}-card-unavailable`} className={card}>
        <LibraryFileTombstone
          fileName={given ?? 'File'}
          reason={refused === 403 ? 'forbidden' : 'gone'}
        />
        {caption && (
          <div className="mt-1 max-w-full text-xs text-fg-secondary [overflow-wrap:anywhere]">
            {caption}
          </div>
        )}
      </div>
    );
  const title = given ?? meta?.filename ?? 'File';
  // A list of files reads nothing per row: the preview is one tap away.
  const file = libraryCardFile(projectId, fileId, meta, !compact);
  const link = {
    projectId,
    fileId,
    filename,
    onClick: onOpen,
    ref: gallery.ref,
    galleryItemId: gallery.galleryItemId,
  };
  const still = stillKindOf(file);
  const version = meta?.updatedAt ?? '';
  const stillFailed = failedVersion === version;
  if (isVisualStill(still) && !stillFailed) {
    const tile = (
      <LibraryFileLink
        {...link}
        // The name replaces what is inside the link, so it has to say a video is one; its
        // length, once known, describes it.
        aria-label={still === 'video' ? `Open video ${title}` : `Open ${title}`}
        aria-describedby={still === 'video' ? lengthId : undefined}
        title={title}
        data-testid={`${testId}-tile`}
        className={`${shape === 'grid' ? 'block w-full' : 'inline-block max-w-full'} rounded-xl align-top no-underline ${FOCUS} ${GALLERY_LANDING}`}
      >
        <FileStillTile
          file={file}
          alt={title}
          shape={shape}
          lengthId={lengthId}
          onFailed={() => {
            setFailedVersion(version);
            onStillFailed?.();
          }}
        />
      </LibraryFileLink>
    );
    if (!showLabel || !given) return tile;
    return (
      <figure className="m-0 flex max-w-full min-w-0 flex-col items-start gap-1">
        {tile}
        <figcaption className="max-w-full text-xs text-fg-secondary [overflow-wrap:anywhere]">
          {given}
        </figcaption>
      </figure>
    );
  }
  return (
    <LibraryFileLink
      {...link}
      aria-label={`Open ${title}`}
      // The name alone would hide what the file is and how big, and where it is in the
      // conversation: the facts line and the caption describe it.
      aria-describedby={caption ? `${factsId} ${captionId}` : factsId}
      data-testid={`${testId}-card`}
      className={`${card} ${FOCUS} ${GALLERY_LANDING}`}
    >
      <FileSummaryRow
        file={file}
        title={title}
        // The label was given by someone else; the filename says what the file really is.
        lead={meta && given && meta.filename !== given ? meta.filename : undefined}
        caption={caption}
        size={compact ? 'sm' : 'md'}
        // A picture that would not draw is not asked for again as a thumbnail.
        read={!compact && !stillFailed}
        // The facts said the file is there, and reading it said it is not: it was deleted
        // since. Asking for the facts again turns the card into "No longer in the library".
        // Once: if the facts still say it is there, the card stays a link to it.
        onGone={() => {
          if (askedAgain.current) return;
          askedAgain.current = true;
          void query.refetch();
        }}
        factsId={factsId}
        captionId={captionId}
      />
    </LibraryFileLink>
  );
}
