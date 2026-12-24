/**
 * "Files in this item": every Library file the agent attached to the ask or to a response, in
 * one place, newest first. A bottom sheet on a phone, a panel at the right edge from 768px.
 * A row opens the file's preview in place; the arrow shows the message the file came from.
 */
import type { InboxItemFile } from '@simple-agent-manager/shared';
import { IconButton } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { CornerDownRight, Paperclip, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { libraryFileQueryOptions } from '../../lib/query-options';
import { fileCountLabel, fileEntryKey } from './inbox-conversation-model';
import { inboxEnvInt } from './inbox-env';
import { formatAge } from './inbox-model';
import { InboxFileLinkCard } from './InboxLinks';
import { InboxSheet } from './InboxSheet';
import type { InboxEntryJump } from './useInboxEntryJump';

const DEFAULT_INBOX_FILES_PAGE = 30;
/**
 * Rows the list shows at a time. Each row reads its file's name and size (one small request,
 * shared with the same file's card in the conversation), so an item at `inbox.itemFilesMax`
 * files does not send them all at once.
 */
const FILES_PAGE = inboxEnvInt(import.meta.env.VITE_INBOX_FILES_PAGE, DEFAULT_INBOX_FILES_PAGE);

/** The largest number the paperclip's badge shows; the button's name has the real one. */
const BADGE_MAX = 99;

/**
 * The paperclip in an item's top bar, with how many files the item has. Nothing when it has
 * none, unless older files were left out of the count. `files` is null until the item read
 * arrives; the row's own count stands in until then. Key it by the item, so an open list never
 * carries over to the next one.
 */
export function InboxFilesButton({
  projectId,
  files,
  truncated,
  listedCount,
  conversationReadable,
  now,
  onJump,
}: {
  projectId: string;
  files: InboxItemFile[] | null;
  truncated: boolean;
  /** The count the list row carries, shown while the item is still being read. */
  listedCount: number;
  /** False for a reader who sees the item without its conversation: only the ask is on the page. */
  conversationReadable: boolean;
  now: number;
  onJump: (jump: Omit<InboxEntryJump, 'seq'>) => void;
}) {
  const [open, setOpen] = useState(false);
  const count = files?.length ?? listedCount;
  const nothing = count === 0 && !truncated;
  // A list left open must not come back by itself if the item's files do.
  if (nothing && open) setOpen(false);
  if (nothing) return null;
  const shown = fileCountLabel(count, truncated);
  return (
    <>
      <IconButton
        label={`Files in this item, ${shown}`}
        icon={<Paperclip size={18} />}
        count={count > BADGE_MAX ? `${BADGE_MAX}+` : shown}
        countTone="muted"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={files === null}
        onClick={() => setOpen(true)}
        showTooltip={false}
        data-testid="inbox-files-button"
      />
      {open && files !== null && (
        <InboxFilesPanel
          projectId={projectId}
          files={files}
          truncated={truncated}
          conversationReadable={conversationReadable}
          now={now}
          onClose={() => setOpen(false)}
          onJump={onJump}
        />
      )}
    </>
  );
}

/** Where a file is shown, with when it was added when that is known. */
function fileNote(file: InboxItemFile, now: number): string {
  const where =
    file.source.kind === 'response'
      ? 'In a response'
      : file.source.kind === 'update'
        ? 'Added in an update'
        : 'On the request';
  return file.addedAt === null
    ? where
    : `${where} · ${formatAge(new Date(file.addedAt).toISOString(), now)} ago`;
}

function InboxFilesPanel({
  projectId,
  files,
  truncated,
  conversationReadable,
  now,
  onClose,
  onJump,
}: {
  projectId: string;
  files: InboxItemFile[];
  /** Older files of the item are not in `files`. */
  truncated: boolean;
  conversationReadable: boolean;
  now: number;
  onClose: () => void;
  /** Show the message a file came from. The panel closes first. */
  onJump: (jump: Omit<InboxEntryJump, 'seq'>) => void;
}) {
  const [shown, setShown] = useState(FILES_PAGE);
  const rest = files.length - shown;
  const list = useRef<HTMLUListElement>(null);
  // The row "Show more files" just revealed first. Focus goes there: the last press removes
  // the button, and focus left on a removed element restarts at the Close button.
  const revealedFrom = useRef<number | null>(null);
  useEffect(() => {
    const from = revealedFrom.current;
    if (from === null) return;
    revealedFrom.current = null;
    const rows = list.current?.querySelectorAll<HTMLElement>('[data-testid="inbox-files-row"]');
    for (const row of Array.from(rows ?? []).slice(from)) {
      const target = row.querySelector<HTMLElement>('button, a[href]');
      if (target) return target.focus();
    }
  }, [shown]);
  return (
    <InboxSheet open onClose={onClose} label="Files in this item" side testId="inbox-files-panel">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--sam-hairline)] py-1 pr-1 pl-4">
        <h2 className="m-0 min-w-0 flex-1 text-[15px] font-semibold text-fg-primary">
          Files in this item
          <span className="ml-2 font-normal text-fg-muted" data-testid="inbox-files-count">
            {fileCountLabel(files.length, truncated)}
          </span>
        </h2>
        <IconButton label="Close" icon={<X size={18} />} onClick={onClose} showTooltip={false} />
      </div>
      <ul
        ref={list}
        className="relative m-0 flex min-h-0 list-none flex-col gap-1.5 overflow-y-auto p-2"
      >
        {files.slice(0, shown).map((file) => (
          <FileRow
            key={file.link.id}
            projectId={projectId}
            file={file}
            target={fileEntryKey(file, conversationReadable)}
            now={now}
            onClose={onClose}
            onJump={onJump}
          />
        ))}
        {rest > 0 && (
          <li className="flex justify-center">
            <button
              type="button"
              onClick={() => {
                revealedFrom.current = shown;
                setShown(shown + FILES_PAGE);
              }}
              data-testid="inbox-files-more"
              className="min-h-11 cursor-pointer rounded-md border-0 bg-transparent px-2 text-sm text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              Show more files ({rest})
            </button>
          </li>
        )}
      </ul>
      {truncated && (
        <p
          className="m-0 shrink-0 border-t border-[var(--sam-hairline)] px-4 py-2 text-xs text-fg-muted"
          data-testid="inbox-files-truncated"
        >
          Older files are not listed here. They are in the conversation.
        </p>
      )}
    </InboxSheet>
  );
}

/** One file: its card, and the arrow to the message it is in when the reader has that message. */
function FileRow({
  projectId,
  file,
  target,
  now,
  onClose,
  onJump,
}: {
  projectId: string;
  file: InboxItemFile;
  /** The turn the file is in (`fileEntryKey`): null is the ask, undefined is no turn to show. */
  target: string | null | undefined;
  now: number;
  onClose: () => void;
  onJump: (jump: Omit<InboxEntryJump, 'seq'>) => void;
}) {
  const queryScope = useQueryScope();
  // The card's own read, shared: a file the agent gave no label is named by its filename here
  // too, so two arrows in one list never read the same.
  const facts = useQuery({
    ...libraryFileQueryOptions(queryScope, projectId, file.link.id),
    enabled: Boolean(queryScope),
    retry: false,
  });
  const name = file.link.label?.trim() || facts.data?.filename || null;
  return (
    <li className="flex min-w-0 items-center gap-0.5" data-testid="inbox-files-row">
      <div className="min-w-0 flex-1">
        <InboxFileLinkCard
          projectId={projectId}
          link={file.link}
          caption={fileNote(file, now)}
          compact
          // The preview opens over the conversation, not over this list.
          onOpen={onClose}
        />
      </div>
      {target !== undefined && (
        <IconButton
          label={`Show ${name ?? 'this file'} in the conversation`}
          icon={<CornerDownRight size={16} />}
          onClick={() => {
            onClose();
            onJump({
              key: target,
              label: target === null ? 'the request' : `the message with ${name ?? 'the file'}`,
            });
          }}
          showTooltip={false}
        />
      )}
    </li>
  );
}
