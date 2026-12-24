import type { InboxConversation, InboxItem, InboxItemContext } from '@simple-agent-manager/shared';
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

import {
  entryKey,
  type InboxConversationEntry,
  latestAgentEntryKey,
  newSinceReplyKey,
  openingEntryKey,
  threadStatusLine,
} from './inbox-conversation-model';
import { holdOpeningTurn } from './inbox-opening-scroll';
import {
  AgentTurn,
  CommentTurn,
  ReplyTurn,
  ResponseTurn,
  UpdateTurn,
} from './InboxConversationTurns';
import { InboxItemBody } from './InboxItemView';
import { ASK_CONTROLS_SLOT, useAnswerControlsHost } from './useAnswerControlsHost';
import { useInboxConversation } from './useInboxConversation';
import {
  ASK_JUMP_HIGHLIGHT,
  type InboxEntryJump,
  SHOW_MORE_TEST_ID,
  useInboxEntryJump,
} from './useInboxEntryJump';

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
  jump = null,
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
  /** A turn to bring into view, asked for from "Files in this item". */
  jump?: InboxEntryJump | null;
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
  const newSince = newSinceReplyKey(
    thread.entries,
    viewerId,
    latestReply && Number.isFinite(repliedAt) ? { userId: latestReply.userId, at: repliedAt } : null
  );
  const status = threadStatusLine(item, thread.entries);
  const names = useMemo(
    () => new Map(latestReply ? [[latestReply.userId, latestReply.name]] : []),
    [latestReply]
  );
  const threadRef = useRef<HTMLDivElement>(null);
  const announcement = useAgentArrivals(thread.settled, lastAgentTurn, opening, threadRef);
  const jumped = useInboxEntryJump(threadRef, jump, thread);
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
      <p role="status" className="sr-only" data-testid="inbox-jump-status">
        {jumped.announcement}
      </p>
      {hasControls && createPortal(controls, controlsHost)}
      <AgentTurn testId="inbox-ask" highlighted={jumped.highlight === ASK_JUMP_HIGHLIGHT}>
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
            data-testid={SHOW_MORE_TEST_ID}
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
      {/* A flat list: the line is a sibling of the turns, so a turn keeps its place (and the
          answer controls moved into it) when the line appears or goes. */}
      {thread.entries.flatMap((entry: InboxConversationEntry) => {
        const key = entryKey(entry);
        const turn = renderTurn(entry, key);
        return key === newSince ? [<NewSinceReply key="new-since-reply" />, turn] : [turn];
      })}
      {status && (
        <p
          className="m-0 flex items-center justify-center gap-2 text-center text-[13px] text-fg-muted"
          data-testid="inbox-thread-status"
        >
          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full bg-[var(--sam-color-warning)]"
          />
          {status}
        </p>
      )}
    </div>
  );

  function renderTurn(entry: InboxConversationEntry, key: string) {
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
            highlighted={jumped.highlight === key}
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
            highlighted={jumped.highlight === key}
          />
        );
    }
  }
}

/** The line above the first thing the agent did since the reader's last reply. */
function NewSinceReply() {
  return (
    <div
      className="flex items-center gap-2"
      role="separator"
      // The turn after it opens with room for this line (`AgentTurn`).
      data-new-since=""
      data-testid="inbox-new-since"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--sam-hairline)]" />
      <span className="text-[11px] font-semibold tracking-wide text-accent uppercase">
        New since your reply
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--sam-hairline)]" />
    </div>
  );
}
