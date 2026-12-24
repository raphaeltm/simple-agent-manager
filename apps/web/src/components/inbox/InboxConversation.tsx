import type {
  InboxConversation,
  InboxItem,
  InboxItemContext,
  InboxItemUpdateNote,
  InboxLink,
  InboxReplyMessage,
} from '@simple-agent-manager/shared';
import { Bot, MessageSquare, Paperclip, PencilLine } from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { formatFileSize } from '../../lib/file-utils';
import { RenderedMarkdown } from '../MarkdownRenderer';
import {
  entryKey,
  type InboxConversationEntry,
  latestAgentEntryKey,
  openingEntryKey,
  replierName,
  replyDisplayText,
  updateNoteSummary,
} from './inbox-conversation-model';
import { formatAge } from './inbox-model';
import { holdOpeningTurn } from './inbox-opening-scroll';
import { InboxItemBody } from './InboxItemView';
import { InboxLinks } from './InboxLinks';
import { ASK_CONTROLS_SLOT, useAnswerControlsHost } from './useAnswerControlsHost';
import { useInboxConversation } from './useInboxConversation';

function AgentAvatar() {
  return (
    <span
      aria-hidden="true"
      className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[var(--sam-person-auto)] text-[var(--sam-person-ink)] ring-2 ring-[var(--sam-separator)]"
    >
      <Bot size={15} strokeWidth={2.2} />
    </span>
  );
}

/** The mark of a note SAM wrote about the agent's edit: quieter than the agent's own avatar. */
function UpdateMark() {
  return (
    <span
      aria-hidden="true"
      className="sam-well grid h-7 w-7 shrink-0 place-items-center rounded-full text-fg-muted"
    >
      <PencilLine size={14} />
    </span>
  );
}

/**
 * An agent turn: avatar in the gutter, the content, then the place the answer controls sit in
 * while this is the newest agent turn (`useAnswerControlsHost`); empty, it takes no room.
 */
function AgentTurn({
  children,
  meta,
  testId,
  turnKey,
  mark,
}: {
  children: ReactNode;
  meta?: string;
  testId: string;
  /** Names the turn so the thread can open at it (`openingEntryKey`). */
  turnKey?: string;
  /** Replaces the agent avatar (an update note). */
  mark?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2.5" data-testid={testId} data-entry-key={turnKey}>
      {mark ?? <AgentAvatar />}
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        {children}
        {/* The time belongs to the message, before the buttons it carries. */}
        {meta && <span className="text-xs text-fg-muted">{meta}</span>}
        <div data-controls-slot={turnKey ?? ASK_CONTROLS_SLOT} className="min-w-0 empty:hidden" />
      </div>
    </div>
  );
}

function ReplyAttachments({ reply }: { reply: InboxReplyMessage }) {
  if (reply.attachments.length === 0) return null;
  return (
    <ul className="m-0 flex max-w-[85%] list-none flex-col items-end gap-1 p-0">
      {reply.attachments.map((file) => (
        <li
          key={file.uploadId}
          className="sam-raised flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-fg-secondary"
        >
          <Paperclip size={13} aria-hidden="true" className="shrink-0 text-fg-muted" />
          <span className="min-w-0 truncate">{file.filename}</span>
          <span className="shrink-0 text-[11px] text-fg-muted">{formatFileSize(file.size)}</span>
        </li>
      ))}
    </ul>
  );
}

/** "12m ago" for a millisecond timestamp. */
function ago(at: number, now: number): string {
  return `${formatAge(new Date(at).toISOString(), now)} ago`;
}

/** The person's reply: an ordinary message in the agent's chat, shown here on the right. */
function ReplyTurn({
  reply,
  turnKey,
  viewerId,
  names,
  now,
}: {
  reply: InboxReplyMessage;
  turnKey: string;
  viewerId: string;
  /** Names the item read knows (the latest replier); a reply message carries only a user id. */
  names: ReadonlyMap<string, string | null>;
  now: number;
}) {
  const text = replyDisplayText(reply);
  const who = replierName({ userId: reply.userId, name: names.get(reply.userId ?? '') }, viewerId);
  return (
    <div
      className="flex min-w-0 flex-col items-end gap-1.5"
      data-testid="inbox-reply"
      data-entry-key={turnKey}
    >
      <span className="sr-only">{who} replied:</span>
      {text && (
        <div className="sam-raised max-w-[85%] rounded-2xl rounded-br-md px-3 py-2 text-[15px] whitespace-pre-wrap break-words text-fg-primary [overflow-wrap:anywhere]">
          {text}
        </div>
      )}
      <ReplyAttachments reply={reply} />
      <span className="flex items-center gap-1 text-xs text-fg-muted">
        <MessageSquare size={12} aria-hidden="true" />
        {who === 'You' ? '' : `${who} · `}Sent in the agent’s chat · {ago(reply.createdAt, now)}
      </span>
    </div>
  );
}

/**
 * The agent's response on the item (an anchored comment, or a follow-up in its thread), with the
 * files and links it attached under its text.
 */
function ResponseTurn({
  projectId,
  turnKey,
  body,
  links,
  at,
  now,
}: {
  projectId: string;
  turnKey: string;
  body: string;
  links: InboxLink[];
  at: number;
  now: number;
}) {
  return (
    <AgentTurn
      testId="inbox-response"
      turnKey={turnKey}
      meta={`Responded on this item · ${ago(at, now)}`}
    >
      <span className="sr-only">The agent responded:</span>
      {/* Agent-written markdown: the renderer never renders raw HTML and sanitizes links. */}
      <div className="min-w-0 text-[15px] text-fg-secondary">
        <RenderedMarkdown content={body} inline />
      </div>
      <InboxLinks projectId={projectId} links={links} label="Files and links on this response" />
    </AgentTurn>
  );
}

/**
 * The note SAM leaves when the agent edits the item: what changed, the agent's own line if it
 * gave one, and the files and links the edit added. Without it an edit only changes the ask at
 * the top, where a returning reader does not look.
 */
function UpdateTurn({
  projectId,
  turnKey,
  update,
  at,
  now,
}: {
  projectId: string;
  turnKey: string;
  update: InboxItemUpdateNote;
  at: number;
  now: number;
}) {
  return (
    <AgentTurn testId="inbox-update" turnKey={turnKey} mark={<UpdateMark />}>
      <p className="m-0 pt-1 text-[13px] break-words text-fg-muted [overflow-wrap:anywhere]">
        <span className="font-medium text-fg-secondary">The agent updated this item.</span>{' '}
        {updateNoteSummary(update)} · {ago(at, now)}
      </p>
      {update.note && (
        // The agent's own line, as plain text.
        <p className="m-0 text-sm whitespace-pre-wrap break-words text-fg-secondary [overflow-wrap:anywhere]">
          {update.note}
        </p>
      )}
      <InboxLinks
        projectId={projectId}
        links={update.addedLinks}
        label="Files and links this update added"
      />
    </AgentTurn>
  );
}

/** A person's comment in a response thread (a task discussion): theirs, not the agent's. */
function CommentTurn({
  body,
  name,
  at,
  now,
}: {
  body: string;
  name: string | null;
  at: number;
  now: number;
}) {
  const who = name ?? 'A teammate';
  return (
    <div
      className="flex min-w-0 flex-col items-end gap-1.5"
      data-testid="inbox-response-person-comment"
    >
      <span className="sr-only">{who} commented:</span>
      <div className="sam-raised max-w-[85%] min-w-0 rounded-2xl rounded-br-md px-3 py-2 text-[15px] text-fg-primary">
        <RenderedMarkdown content={body} inline />
      </div>
      <span className="text-xs text-fg-muted">
        {who} commented on this item · {ago(at, now)}
      </span>
    </div>
  );
}

/**
 * Opening an item starts at `opening`: the first thing the agent did since the reader's last
 * reply, or its newest turn when nobody has replied (`openingEntryKey`). An agent turn that
 * arrives while the item is open is announced. Both wait until the newest turn is known
 * (`settled`), so pages read to find it announce nothing. Runs once per item: the thread is
 * keyed by ref, and a refetch never moves the reader. The opening turn is held in place while
 * what is above it loads, until the reader touches the page (`holdOpeningTurn`).
 */
function useAgentArrivals(
  settled: boolean,
  latest: string | null,
  opening: string | null,
  threadRef: RefObject<HTMLDivElement | null>
): string {
  const seen = useRef<string | null | undefined>(undefined);
  const [announcement, setAnnouncement] = useState('');
  const releaseHold = useRef<(() => void) | null>(null);
  const pendingAnnouncement = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      releaseHold.current?.();
      clearTimeout(pendingAnnouncement.current);
    },
    []
  );
  useEffect(() => {
    if (!settled) return;
    if (seen.current === undefined) {
      seen.current = latest;
      if (!opening) return;
      const thread = threadRef.current;
      if (!thread) return;
      for (const turn of thread.querySelectorAll<HTMLElement>('[data-entry-key]'))
        if (turn.dataset.entryKey === opening) {
          releaseHold.current = holdOpeningTurn(thread, turn);
          break;
        }
      return;
    }
    if (latest && latest !== seen.current) {
      seen.current = latest;
      const text = latest.startsWith('update:')
        ? 'The agent updated this item.'
        : 'The agent responded on this item.';
      // A status region is read out when its text changes. Two edits in a row say the same
      // thing, so empty it first and write the line in the next task: every arrival is a change.
      setAnnouncement('');
      clearTimeout(pendingAnnouncement.current);
      pendingAnnouncement.current = setTimeout(() => setAnnouncement(text), 0);
    }
  }, [settled, latest, opening, threadRef]);
  return announcement;
}

/**
 * An inbox item as a conversation (idea 01M7N16AF5HDPH1ZND4D4RJ00J). The ask is the agent's first
 * message; the person's replies, the agent's responses and the notes of its edits follow in time
 * order. The answer controls sit on the newest agent turn, so there is only ever one set: inside
 * the ask until the agent responds or edits the item, then on that newest turn. They are mounted
 * once and moved there (`useAnswerControlsHost`), so an arrival never resets an answer in progress.
 */
export function InboxConversationThread({
  item,
  context,
  conversation,
  now,
  viewerId,
  stackPosition,
  detail,
  headingRef,
  controls,
}: {
  item: InboxItem;
  context: InboxItemContext | null;
  /** The first conversation page, from the item read; null when the reader cannot see the chat. */
  conversation: InboxConversation | null;
  now: number;
  viewerId: string;
  stackPosition: { index: number; total: number; topic: string | null } | null;
  detail?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  controls: ReactNode;
}) {
  const thread = useInboxConversation({
    projectId: item.projectId,
    itemRef: item.ref,
    first: conversation,
  });
  const lastAgentTurn = latestAgentEntryKey(thread.entries);
  const latestReply = item.latestReply;
  const repliedAt = latestReply ? Date.parse(latestReply.repliedAt) : Number.NaN;
  const opening = openingEntryKey(
    thread.entries,
    viewerId,
    Number.isFinite(repliedAt) ? repliedAt : null
  );
  const names = useMemo(
    () => new Map(latestReply ? [[latestReply.userId, latestReply.name]] : []),
    [latestReply]
  );
  const threadRef = useRef<HTMLDivElement>(null);
  const announcement = useAgentArrivals(thread.settled, lastAgentTurn, opening, threadRef);
  const hasControls = controls !== null && controls !== undefined && controls !== false;
  const controlsHost = useAnswerControlsHost(
    threadRef,
    hasControls ? (lastAgentTurn ?? ASK_CONTROLS_SLOT) : null
  );
  return (
    <div ref={threadRef} className="flex min-w-0 flex-col gap-5" data-testid="inbox-conversation">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {hasControls && createPortal(controls, controlsHost)}
      <AgentTurn testId="inbox-ask">
        <InboxItemBody
          item={item}
          context={context}
          now={now}
          stackPosition={stackPosition}
          detail={detail}
          headingRef={headingRef}
        />
      </AgentTurn>
      {(thread.hasMore || thread.loadingMore || thread.loadError) && (
        <div className="flex flex-wrap items-center gap-2 pl-[38px]">
          {/* One button throughout, so focus stays on it while the next page loads. */}
          <button
            type="button"
            onClick={thread.loadMore}
            aria-disabled={thread.loadingMore}
            aria-busy={thread.loadingMore}
            className="min-h-11 cursor-pointer rounded-md border-0 bg-transparent px-1 text-sm text-accent hover:underline aria-disabled:cursor-default aria-disabled:text-fg-muted aria-disabled:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          >
            {thread.loadingMore
              ? 'Loading more of the conversation…'
              : thread.loadError
                ? 'Could not load more. Try again'
                : 'Show more of the conversation'}
          </button>
        </div>
      )}
      {thread.olderUpdateNotes && (
        <p className="m-0 pl-[38px] text-xs text-fg-muted" data-testid="inbox-updates-truncated">
          The agent edited this item many times. Only its most recent edits are shown.
        </p>
      )}
      {thread.entries.map((entry: InboxConversationEntry) => {
        const key = entryKey(entry);
        switch (entry.kind) {
          case 'reply':
            return (
              <ReplyTurn
                key={key}
                turnKey={key}
                reply={entry.reply}
                viewerId={viewerId}
                names={names}
                now={now}
              />
            );
          case 'comment':
            return (
              <CommentTurn key={key} body={entry.body} name={entry.name} at={entry.at} now={now} />
            );
          case 'response':
            return (
              <ResponseTurn
                key={key}
                turnKey={key}
                projectId={item.projectId}
                body={entry.body}
                links={entry.links}
                at={entry.at}
                now={now}
              />
            );
          case 'update':
            return (
              <UpdateTurn
                key={key}
                turnKey={key}
                projectId={item.projectId}
                update={entry.update}
                at={entry.at}
                now={now}
              />
            );
        }
      })}
    </div>
  );
}
