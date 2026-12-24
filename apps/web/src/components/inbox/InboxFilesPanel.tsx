/**
 * "Files in this item": every Library file the agent attached to the ask or to a response, in
 * one place, newest first. A bottom sheet on a phone, a panel at the right edge from 768px.
 * A row opens the file's preview in place; the arrow shows the message the file came from.
 */
import type { InboxItemFile } from '@simple-agent-manager/shared';
import { IconButton, useModalInteraction } from '@simple-agent-manager/ui';
import { CornerDownRight, Paperclip, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { fileCountLabel, fileEntryKey } from './inbox-conversation-model';
import { formatAge } from './inbox-model';
import { InboxFileLinkCard } from './InboxLinks';
import type { InboxEntryJump } from './useInboxEntryJump';

/**
 * The paperclip in an item's top bar, with how many files the item has. Nothing when it has
 * none. `files` is null until the item read arrives; the row's own count stands in until then.
 * Key it by the item, so an open list never carries over to the next one.
 */
export function InboxFilesButton({
  projectId,
  files,
  truncated,
  listedCount,
  now,
  onJump,
}: {
  projectId: string;
  files: InboxItemFile[] | null;
  truncated: boolean;
  /** The count the list row carries, shown while the item is still being read. */
  listedCount: number;
  now: number;
  onJump: (jump: Omit<InboxEntryJump, 'seq'>) => void;
}) {
  const [open, setOpen] = useState(false);
  const count = files?.length ?? listedCount;
  if (count === 0) return null;
  const shown = fileCountLabel(count, truncated);
  return (
    <>
      <IconButton
        label={`Files in this item, ${shown}`}
        icon={<Paperclip size={18} />}
        count={shown}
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
          now={now}
          onClose={() => setOpen(false)}
          onJump={(file) => {
            const name = file.link.label?.trim();
            onJump({
              key: fileEntryKey(file),
              label:
                file.source.kind === 'ask'
                  ? 'the request'
                  : `the message with ${name || 'the file'}`,
            });
          }}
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
        ? 'Added by an edit'
        : 'On the request';
  return file.addedAt === null
    ? where
    : `${where} · ${formatAge(new Date(file.addedAt).toISOString(), now)} ago`;
}

export function InboxFilesPanel({
  projectId,
  files,
  truncated,
  now,
  onClose,
  onJump,
}: {
  projectId: string;
  files: InboxItemFile[];
  /** The item has more linked responses than the read covers: older files are not listed. */
  truncated: boolean;
  now: number;
  onClose: () => void;
  /** Show the message a file came from. The panel closes first. */
  onJump: (file: InboxItemFile) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalInteraction({
    enabled: true,
    modalRef: ref,
    onEscape: onClose,
    restoreFocus: true,
    lockScroll: true,
    isolateBackground: true,
  });
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end md:flex-row md:items-stretch md:justify-end md:p-4"
      data-sam-modal-root=""
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close files"
        onClick={onClose}
        className="absolute inset-0 cursor-default border-0 bg-black/50 md:bg-black/25"
      />
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Files in this item"
        data-testid="inbox-files-panel"
        className="sam-glass sam-glass-rim sam-glass-live relative flex max-h-[85dvh] w-full min-w-0 flex-col rounded-t-[var(--sam-radius-pane)] pb-[env(safe-area-inset-bottom)] outline-none md:max-h-none md:w-[400px] md:rounded-[var(--sam-radius-pane)] md:pb-0"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--sam-hairline)] py-1 pr-1 pl-4">
          <h2 className="m-0 min-w-0 flex-1 text-[15px] font-semibold text-fg-primary">
            Files in this item
            <span className="ml-2 font-normal text-fg-muted" data-testid="inbox-files-count">
              {fileCountLabel(files.length, truncated)}
            </span>
          </h2>
          <IconButton label="Close" icon={<X size={18} />} onClick={onClose} showTooltip={false} />
        </div>
        <ul className="relative m-0 flex min-h-0 list-none flex-col gap-1.5 overflow-y-auto p-2">
          {files.map((file) => (
            <li
              key={file.link.id}
              className="flex min-w-0 items-center gap-0.5"
              data-testid="inbox-files-row"
            >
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
              <IconButton
                label={`Show ${file.link.label?.trim() || 'this file'} in the conversation`}
                icon={<CornerDownRight size={16} />}
                onClick={() => {
                  onClose();
                  onJump(file);
                }}
                showTooltip={false}
              />
            </li>
          ))}
        </ul>
        {truncated && (
          <p
            className="m-0 shrink-0 border-t border-[var(--sam-hairline)] px-4 py-2 text-xs text-fg-muted"
            data-testid="inbox-files-truncated"
          >
            This item has more files than are listed here. Older ones are in the conversation.
          </p>
        )}
      </div>
    </div>,
    document.body
  );
}
