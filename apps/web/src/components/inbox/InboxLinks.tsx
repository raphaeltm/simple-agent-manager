/**
 * The references an agent attached: to the item, to one of its responses, or added by an
 * update. A Library file is shown in place: a picture or a video as a picture, anything else as
 * a card the reader can open. Every other kind is a chip. Each one resolves with the reader's
 * own access.
 */
import type { InboxLink } from '@simple-agent-manager/shared';
import { useQueries } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../hooks/useQueryScope';
import { isVisualStill, stillKindOf } from '../file-card/file-still';
import { FILE_CARD_WIDTH } from '../file-card/FileCard';
import {
  libraryCardFile,
  libraryFileFactsQuery,
  refusalStatus,
} from '../library/library-card-file';
import { LibraryFileCard } from '../library/LibraryFileCard';
import { LibraryFileLink } from '../library/LibraryFileLink';
import { isLibraryFileLink, linkIcon, linkLabel, linkTarget } from './inbox-model';

/** One attached Library file: the shared card, called what the agent called the file. */
export function InboxFileLinkCard({
  link,
  ...card
}: {
  projectId: string;
  link: InboxLink;
  /** A line under the facts: where the file is in the conversation ("Files in this item"). */
  caption?: string;
  /** A row in a list of files: the full width, and nothing read from the file for each row. */
  compact?: boolean;
  /** `grid` crops a picture to a cell shared with its neighbours. */
  shape?: 'natural' | 'grid';
  /** Called when the reader opens the file, before its preview shows. */
  onOpen?: () => void;
  /** The file's picture would not draw, so it is a card now. */
  onStillFailed?: () => void;
}) {
  return <LibraryFileCard {...card} fileId={link.id} label={link.label} testId="inbox-file" />;
}

const NONE: ReadonlySet<string> = new Set();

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
 * Library files first, in the order the agent gave: pictures and videos as pictures (two or
 * more in a row share the two columns), other files as cards. Then the other references as
 * chips. `label` names the group for assistive technology ("Files and links on this response").
 *
 * The files are one list whose items never change place or key. What a file turns out to be
 * only changes how wide its item is, so a card that has started reading its file is never
 * taken off the page and put back to make room for a neighbour.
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
  const queryScope = useQueryScope();
  const files = links.filter(isLibraryFileLink);
  const others = links.filter((link) => !isLibraryFileLink(link));
  // The same reads the cards make (one per file, shared): here they say which files are
  // pictures, so neighbours can be laid out together.
  const facts = useQueries({
    queries: files.map((link) => libraryFileFactsQuery(queryScope, projectId, link.id)),
  });
  // Pictures that would not draw: each is a card now, and takes the full row like one.
  const [undrawn, setUndrawn] = useState<ReadonlySet<string>>(NONE);
  if (links.length === 0) return null;
  // The same reference can be attached twice, so its position is part of its key.
  const keyOf = (link: InboxLink, index: number) => `${index}:${link.kind}:${link.id}`;
  // A picture that would not draw is one version of a file: a file replaced since is tried again.
  const drawKeyOf = (link: InboxLink, index: number) =>
    `${keyOf(link, index)}@${facts[index]?.data?.updatedAt ?? ''}`;
  const visual = files.map((link, index) => {
    const meta = facts[index]?.data;
    // As the card decides it: facts once read stand through a failed re-read, and only a
    // refusal (deleted, or not the reader's) takes the picture away.
    if (!meta || refusalStatus(facts[index]?.error) !== null) return false;
    if (undrawn.has(drawKeyOf(link, index))) return false;
    return isVisualStill(stillKindOf(libraryCardFile(projectId, link.id, meta, true)));
  });
  const shared = visual.map(
    (is, index) => is && (visual[index - 1] === true || visual[index + 1] === true)
  );
  return (
    <div
      role="group"
      aria-label={label}
      className="flex min-w-0 flex-col gap-2"
      data-testid="inbox-links"
    >
      {files.length > 0 && (
        <ul
          data-testid="inbox-file-list"
          className={`m-0 grid w-full ${FILE_CARD_WIDTH} list-none grid-cols-2 gap-2 p-0`}
        >
          {files.map((link, index) => {
            const key = keyOf(link, index);
            return (
              <li
                key={key}
                data-testid={shared[index] ? 'inbox-file-cell' : undefined}
                className={shared[index] ? 'min-w-0' : 'col-span-2 min-w-0'}
              >
                <InboxFileLinkCard
                  projectId={projectId}
                  link={link}
                  shape={shared[index] ? 'grid' : 'natural'}
                  onStillFailed={() =>
                    setUndrawn((before) => new Set(before).add(drawKeyOf(link, index)))
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      <InboxLinkChips projectId={projectId} links={others} />
    </div>
  );
}
