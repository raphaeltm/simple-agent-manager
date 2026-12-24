/**
 * The references an agent attached: to the item, to one of its responses, or added by an
 * update. A Library file is a card the reader can open in place; every other kind is a chip.
 * Each one resolves with the reader's own access.
 */
import type { InboxLink } from '@simple-agent-manager/shared';
import { useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { ApiClientError } from '../../lib/api/client';
import { getLibraryFilePreviewUrl } from '../../lib/api/library';
import { libraryFileQueryOptions } from '../../lib/query-options';
import { LibraryFileCardBody, LibraryFileTombstone } from '../library/LibraryFileCard';
import { LibraryFileLink } from '../library/LibraryFileLink';
import { isLibraryFileLink, linkIcon, linkLabel, linkTarget } from './inbox-model';

/** Gone (404) and not yours (403) are answers, not faults: asking again changes nothing. */
const isRefusal = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 404 || error.status === 403);

const CARD =
  'sam-raised block w-full max-w-[440px] min-w-0 rounded-xl px-3 py-2.5 text-left no-underline';

/**
 * One Library file as a card: what the agent called it, the file's own name and size, and a
 * thumbnail when it is a picture. The facts are read with the reader's access (one request per
 * file, shared with the preview it opens); a file that is gone, or not theirs to see, says which.
 * Any other failure leaves the card a working link to the file.
 */
export function InboxFileLinkCard({
  projectId,
  link,
  caption,
  compact = false,
  onOpen,
}: {
  projectId: string;
  link: InboxLink;
  /** A line under the facts: where the file is in the conversation ("Files in this item"). */
  caption?: string;
  /** A row in a list of files: the full width, and no thumbnail read for each row. */
  compact?: boolean;
  /** Called when the reader opens the file, before its preview shows. */
  onOpen?: () => void;
}) {
  const queryScope = useQueryScope();
  const factsId = useId();
  const captionId = useId();
  const file = useQuery({
    ...libraryFileQueryOptions(queryScope, projectId, link.id),
    enabled: Boolean(queryScope),
    // One retry for a fault, as everywhere in the app; none for a refusal.
    retry: (failures, error) => !isRefusal(error) && failures < 1,
  });
  const given = link.label?.trim() || null;
  const meta = file.data;
  // A refusal counts even over facts read earlier: a file deleted since must not stay a live card.
  const refused =
    file.error instanceof ApiClientError && isRefusal(file.error) ? file.error.status : null;
  const card = compact ? `${CARD} max-w-none` : CARD;
  if (refused !== null)
    return (
      <div data-testid="inbox-file-card-unavailable" className={card}>
        <LibraryFileTombstone
          fileName={given ?? 'File'}
          reason={refused === 403 ? 'forbidden' : 'gone'}
        />
        {caption && <div className="mt-1 text-xs break-words text-fg-secondary">{caption}</div>}
      </div>
    );
  const title = given ?? meta?.filename ?? 'File';
  return (
    <LibraryFileLink
      projectId={projectId}
      fileId={link.id}
      filename={meta?.filename ?? given ?? undefined}
      aria-label={`Open ${title}`}
      // The name alone would hide what the file is and how big, and where it is in the
      // conversation: the facts line and the caption describe it.
      aria-describedby={caption ? `${factsId} ${captionId}` : factsId}
      data-testid="inbox-file-card"
      onClick={onOpen}
      className={`${card} cursor-pointer hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring`}
    >
      <LibraryFileCardBody
        fileName={meta?.filename}
        title={title}
        mimeType={meta?.mimeType}
        sizeBytes={meta?.sizeBytes}
        // The agent wrote the label; the filename says what the file really is.
        label={meta && given && meta.filename !== given ? meta.filename : 'Library file'}
        caption={caption}
        // A list of files reads no picture per row: the preview is one tap away.
        previewUrl={meta && !compact ? getLibraryFilePreviewUrl(projectId, link.id) : undefined}
        markdownPreview={false}
        wrapName
        factsId={factsId}
        captionId={captionId}
      />
    </LibraryFileLink>
  );
}

/** Links as one scrolling row of chips. */
export function InboxLinkChips({ projectId, links }: { projectId: string; links: InboxLink[] }) {
  if (links.length === 0) return null;
  const chip =
    'flex h-11 max-w-[16rem] shrink-0 items-center gap-1.5 rounded-full border border-[var(--sam-chip-edge)] bg-[var(--sam-chip-bg)] px-3 text-[13px] text-fg-primary no-underline sm:h-9';
  return (
    <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none]">
      {links.map((link, index) => {
        const Icon = linkIcon(link);
        const target = linkTarget(projectId, link);
        const content = (
          <>
            <Icon size={13} aria-hidden="true" className="shrink-0 text-fg-muted" />
            <span className="min-w-0 truncate">{linkLabel(link)}</span>
          </>
        );
        // The same reference can be attached twice, so its position is part of its key.
        const key = `${index}:${link.kind}:${link.id}`;
        if (!target)
          return (
            <span key={key} className={chip}>
              {content}
            </span>
          );
        return target.external ? (
          <a
            key={key}
            href={target.href}
            target="_blank"
            rel="noopener noreferrer"
            className={chip}
            title={target.href}
          >
            {content}
            {/* The agent wrote the label; the host says where the link really goes. */}
            {target.host && (
              <span className="shrink-0 text-[11px] text-fg-muted">· {target.host}</span>
            )}
          </a>
        ) : target.libraryFileId ? (
          <LibraryFileLink
            key={key}
            projectId={projectId}
            fileId={target.libraryFileId}
            filename={link.label?.trim() || undefined}
            className={chip}
          >
            {content}
          </LibraryFileLink>
        ) : (
          <Link key={key} to={target.href} className={chip}>
            {content}
          </Link>
        );
      })}
    </div>
  );
}

/**
 * Library files first, as cards one under another, then the other references as chips.
 * `label` names the group for assistive technology ("Files and links on this response").
 */
export function InboxLinks({
  projectId,
  links,
  label,
}: {
  projectId: string;
  links: InboxLink[];
  label: string;
}) {
  const files = links.filter(isLibraryFileLink);
  const others = links.filter((link) => !isLibraryFileLink(link));
  if (links.length === 0) return null;
  return (
    <div
      role="group"
      aria-label={label}
      className="flex min-w-0 flex-col gap-2"
      data-testid="inbox-links"
    >
      {files.length > 0 && (
        <ul className="m-0 flex min-w-0 list-none flex-col gap-2 p-0">
          {files.map((link, index) => (
            <li key={`${index}:${link.kind}:${link.id}`} className="min-w-0">
              <InboxFileLinkCard projectId={projectId} link={link} />
            </li>
          ))}
        </ul>
      )}
      <InboxLinkChips projectId={projectId} links={others} />
    </div>
  );
}
