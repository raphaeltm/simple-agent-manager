/**
 * A Library file shown in place, wherever one is referenced: attached to an inbox item or a
 * response, listed in "Files in this item", or placed in the text of a message. A picture or a
 * video is shown as a picture; anything else is a card. A tap opens the Library preview.
 */
import { useQuery } from '@tanstack/react-query';
import { FileWarning } from 'lucide-react';
import { type FC, useId, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { isVisualStill, stillKindOf } from '../file-card/file-still';
import { FileStillTile, FileSummaryRow } from '../file-card/FileCard';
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

const FOCUS =
  'cursor-pointer hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

const CARD =
  'sam-raised block w-full max-w-[440px] min-w-0 rounded-xl px-3 py-2.5 text-left no-underline';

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
  /** Prefix of the test ids: `<testId>-card`, `<testId>-tile`, `<testId>-card-unavailable`. */
  testId?: string;
}) {
  const queryScope = useQueryScope();
  const factsId = useId();
  const captionId = useId();
  const [stillFailed, setStillFailed] = useState(false);
  const query = useQuery(libraryFileFactsQuery(queryScope, projectId, fileId));
  const given = label?.trim() || null;
  const meta = query.data;
  // A refusal counts even over facts read earlier: a file deleted since must not stay a live card.
  const refused = refusalStatus(query.error);
  const row = shape === 'grid' ? 'col-span-2' : '';
  const card = `${CARD} ${compact ? 'max-w-none' : ''} ${row}`;
  if (refused !== null)
    return (
      <div data-testid={`${testId}-card-unavailable`} className={card}>
        <LibraryFileTombstone
          fileName={given ?? 'File'}
          reason={refused === 403 ? 'forbidden' : 'gone'}
        />
        {caption && <div className="mt-1 text-xs break-words text-fg-secondary">{caption}</div>}
      </div>
    );
  const title = given ?? meta?.filename ?? 'File';
  // A list of files reads nothing per row: the preview is one tap away.
  const file = libraryCardFile(projectId, fileId, meta, !compact);
  const link = {
    projectId,
    fileId,
    filename: meta?.filename ?? given ?? undefined,
    'aria-label': `Open ${title}`,
    onClick: onOpen,
  };
  if (isVisualStill(stillKindOf(file)) && !stillFailed) {
    const tile = (
      <LibraryFileLink
        {...link}
        title={title}
        data-testid={`${testId}-tile`}
        className={`${shape === 'grid' ? 'block w-full' : 'inline-block max-w-full'} rounded-xl align-top no-underline ${FOCUS}`}
      >
        <FileStillTile
          file={file}
          alt={title}
          shape={shape}
          onFailed={() => setStillFailed(true)}
        />
      </LibraryFileLink>
    );
    if (!showLabel || !given) return tile;
    return (
      <figure className="m-0 flex min-w-0 flex-col items-start gap-1">
        {tile}
        <figcaption className="text-xs break-words text-fg-secondary">{given}</figcaption>
      </figure>
    );
  }
  return (
    <LibraryFileLink
      {...link}
      // The name alone would hide what the file is and how big, and where it is in the
      // conversation: the facts line and the caption describe it.
      aria-describedby={caption ? `${factsId} ${captionId}` : factsId}
      data-testid={`${testId}-card`}
      className={`${card} ${FOCUS}`}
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
        factsId={factsId}
        captionId={captionId}
      />
    </LibraryFileLink>
  );
}
