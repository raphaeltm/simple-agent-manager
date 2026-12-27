import { Pane } from '@simple-agent-manager/ui';
import { ChevronDown } from 'lucide-react';
import { type ReactNode, type RefObject } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import { ImmersiveChatToggle } from './ImmersiveChatToggle';
import { CHAT_LIST_COMPONENTS, type ChatListContext } from './MessageListScaffold';
import { isChatEndedNotice } from './sam-notice/notice-items';
import type { DisplayItem } from './tool-call-groups';
import { useReaderScrolledUp } from './useReaderScrolledUp';
import type { UseSessionLifecycleResult } from './useSessionLifecycle.types';
import { useStayAtEndWhenChatEnds } from './useStayAtEndWhenChatEnds';

interface ConversationPaneProps {
  lc: UseSessionLifecycleResult;
  displayItems: DisplayItem[];
  chatLogRef: RefObject<HTMLDivElement | null>;
  virtuosoRef: RefObject<VirtuosoHandle | null>;
  renderItem: (index: number, item: DisplayItem) => ReactNode;
  listContext: ChatListContext;
  /** Selected-text comment controls, positioned over the conversation. */
  selectionControls: ReactNode;
  /** Docked desktop comments rail, beside the conversation. */
  commentRail: ReactNode;
  /** Session tool rail on the pane's right edge (phones; desktop puts it in its own pane). */
  toolRail: ReactNode;
  /** Requests without a matching tool call render at the live conversation tail. */
  tail: ReactNode;
  /** Transient status capsules, floating over the top of the conversation. */
  statusCapsules?: ReactNode;
}

/**
 * The quiet pane the conversation sits in. `overflow-hidden` keeps the virtual list inside the
 * pane's rounded corners; the list scrolls itself.
 */
const PANE_CLASS_NAME =
  'relative flex min-h-[min(180px,28dvh)] min-w-0 flex-1 flex-row overflow-hidden';

/** The conversation itself — virtualized, DO-only — or its empty state. */
export function ConversationPane({
  lc,
  displayItems,
  chatLogRef,
  virtuosoRef,
  renderItem,
  listContext,
  selectionControls,
  commentRail,
  toolRail,
  tail,
  statusCapsules,
}: Readonly<ConversationPaneProps>) {
  const scrollToEnd = () => virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end' });
  const newestItem = displayItems.at(-1);
  const { reportAtEnd, reportScrollUp } = useStayAtEndWhenChatEnds(
    lc.sessionState === 'terminated',
    newestItem !== undefined && isChatEndedNotice(newestItem),
    chatLogRef,
    // To the very end: the last row alone would leave out the space below it.
    () => virtuosoRef.current?.scrollTo({ top: Number.MAX_SAFE_INTEGER })
  );
  const [readerScrolledUp, scrollIntentHandlers] = useReaderScrolledUp(reportScrollUp);

  if (displayItems.length === 0) {
    return (
      <Pane variant="quiet" className={PANE_CLASS_NAME}>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {statusCapsules}
            {tail ? (
              <div className="min-h-0 flex-1 overflow-y-auto pt-3">{tail}</div>
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <span className="text-fg-muted text-sm">
                  {lc.sessionState === 'active'
                    ? 'Waiting for messages...'
                    : 'No messages in this session.'}
                </span>
              </div>
            )}
          </div>
          {commentRail}
        </div>
        {toolRail}
      </Pane>
    );
  }

  return (
    <Pane variant="quiet" className={PANE_CLASS_NAME}>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
        {/* Status capsules float over the top of the log, outside its live region: they
            announce themselves. */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {statusCapsules}
          <div
            ref={chatLogRef}
            className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            role="log"
            aria-live="polite"
            aria-label="Conversation"
            {...scrollIntentHandlers}
          >
            <div className="flex-1 min-h-0">
              <Virtuoso
                ref={virtuosoRef}
                style={{ height: '100%' }}
                data={displayItems}
                firstItemIndex={lc.firstItemIndex}
                initialTopMostItemIndex={displayItems.length - 1}
                followOutput={(isAtBottom: boolean) => (isAtBottom ? 'smooth' : false)}
                alignToBottom
                atBottomThreshold={50}
                atBottomStateChange={(atBottom) => {
                  reportAtEnd(atBottom);
                  lc.setShowScrollButton(!atBottom);
                }}
                // A chat opens on its newest page; scrolling up to the top pages older
                // history in (the list header's "Load earlier messages" button stays
                // as the visible and keyboard path to the same load). Only once the
                // reader has scrolled up: Virtuoso reports the top as reached
                // whenever the first row is rendered, and a page of tool calls can
                // fold into a few rows that fit on screen, so opening such a chat
                // would otherwise page its whole history in unasked.
                startReached={lc.hasMore && readerScrolledUp ? lc.loadMore : undefined}
                overscan={200}
                itemContent={renderItem}
                context={listContext}
                components={CHAT_LIST_COMPONENTS}
              />
            </div>

            {/* Scroll to bottom button */}
            {lc.showScrollButton && (
              <button
                type="button"
                onClick={() => {
                  virtuosoRef.current?.scrollToIndex({
                    index: 'LAST',
                    behavior: 'smooth',
                  });
                }}
                className="sam-scroll-button sam-raised absolute right-4 z-10 flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border-0 shadow-[var(--sam-glass-v2-depth-slab)] hover:brightness-110"
                data-agent-active={lc.agentActivity !== 'idle'}
                aria-label="Scroll to bottom"
              >
                <ChevronDown size={16} className="text-fg-muted" />
              </button>
            )}

            <ImmersiveChatToggle
              agentActive={lc.agentActivity !== 'idle'}
              atBottom={!lc.showScrollButton}
              scrollToBottom={scrollToEnd}
            />

            {selectionControls}
          </div>
        </div>
        {commentRail}
      </div>
      {toolRail}
    </Pane>
  );
}
