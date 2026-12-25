import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useRequestsHeld } from '../../../lib/request-gate';
import type { MessageCommentDraft, UiMessageCommentThread } from './comment-utils';
import type { MessageCommentRowState } from './CommentableConversationItem';
import { SelectionActionBar, SelectionPopover } from './CommentPrimitives';
import { type CommentActions, MobileSelectedTextCommentComposer } from './MessageCommentPanels';
import { useCommentQuoteHighlights } from './useCommentQuoteHighlights';
import { useCoarsePointer, useCommentSelection } from './useCommentSelection';
import { useCommentsRailViewport } from './useCommentsRailViewport';
import { type useMessageComments } from './useMessageComments';

type MessageCommentsController = ReturnType<typeof useMessageComments>;

export function useProjectMessageCommentUi({
  messageComments,
  canComment,
  canSendToAgent,
  hasMessages,
  chatLogRef,
  sessionId,
  projectId,
  onRequestCommentSurface,
  focusCommentThreadId,
  commentSurfaceOpen = false,
  rowIdFor,
}: {
  messageComments: MessageCommentsController;
  /** Start threads, including from selected text. Every project member who can see the session. */
  canComment: boolean;
  /** Offer Send to agent anywhere in the comment UI. Session owner and grantees only. */
  canSendToAgent: boolean;
  hasMessages: boolean;
  chatLogRef: RefObject<HTMLDivElement | null>;
  sessionId: string;
  /** Scopes the @mention member list. */
  projectId: string;
  onRequestCommentSurface?: () => void;
  /**
   * A thread to open focused, from a route-level deep link (`?commentThread=`, set by the
   * comment reader's "Open in chat" and by older comment notifications). Latched: it may be cleared from the URL before the threads have loaded.
   */
  focusCommentThreadId?: string | null;
  /** The docked comments rail (or the phone comments drawer) is open. */
  commentSurfaceOpen?: boolean;
  /**
   * The rendered row a message id is in (`useConversationJump`). A thread can be anchored to a
   * later streamed chunk of a reply, which renders inside the reply's row, not a row of its own.
   */
  rowIdFor?: (messageId: string) => string | null;
}) {
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [focusedCommentId, setFocusedCommentId] = useState<string | null>(null);
  const [draft, setDraft] = useState<MessageCommentDraft | null>(null);
  const [pendingFocusThreadId, setPendingFocusThreadId] = useState<string | null>(
    focusCommentThreadId ?? null
  );

  // The selection bar is drawn outside the page, so the saved-chat frame cannot disable it.
  const requestsHeld = useRequestsHeld();
  const { selection, clear: clearSelection } = useCommentSelection(
    canComment && hasMessages && !requestsHeld,
    chatLogRef
  );
  const coarsePointer = useCoarsePointer();
  const usesDesktopRail = useCommentsRailViewport();

  const startComment = useCallback(
    (nextDraft: MessageCommentDraft) => {
      setDraft(nextDraft);
      setActiveMessageId(nextDraft.anchorId);
      setFocusedCommentId(null);
      if (usesDesktopRail) onRequestCommentSurface?.();
      clearSelection();
    },
    [clearSelection, onRequestCommentSurface, usesDesktopRail]
  );

  const clearDraft = useCallback(() => setDraft(null), []);

  /*
   * Changes each time someone is sent to a thread (a deep link, a thread's View or chip), so
   * its quoted words are brought on screen even when it is the thread already focused. A click
   * on the painted words themselves does not change it: the reader is looking at them.
   */
  const [revealKey, setRevealKey] = useState<string | null>(null);
  const revealCount = useRef(0);
  const requestReveal = useCallback((threadId: string) => {
    revealCount.current += 1;
    setRevealKey(`${threadId}:${revealCount.current}`);
  }, []);

  const focusThread = useCallback(
    (messageId: string, commentId?: string) => {
      setActiveMessageId(messageId);
      setFocusedCommentId(commentId ?? null);
      if (usesDesktopRail) onRequestCommentSurface?.();
    },
    [onRequestCommentSurface, usesDesktopRail]
  );

  const selectMessageComments = useCallback(
    (messageId: string, commentId?: string) => {
      focusThread(messageId, commentId);
      if (commentId) requestReveal(commentId);
    },
    [focusThread, requestReveal]
  );

  const { createThread, reply, resolve, reopen, sendToAgent } = messageComments;
  // The viewer's capabilities are baked in here, once: a reader's actions have no
  // `sendToAgent`, so no surface reached through them can offer it.
  const actions = useMemo<CommentActions>(
    () => ({
      mentionProjectId: projectId,
      createThread,
      reply,
      resolve,
      reopen,
      sendToAgent: canSendToAgent ? sendToAgent : undefined,
    }),
    [canSendToAgent, createThread, projectId, reopen, reply, resolve, sendToAgent]
  );

  useEffect(() => {
    setActiveMessageId(null);
    setFocusedCommentId(null);
    setDraft(null);
    clearSelection();
  }, [clearSelection, sessionId]);

  // A new deep link (another notification for this same session) replaces the pending one.
  useEffect(() => {
    if (focusCommentThreadId) setPendingFocusThreadId(focusCommentThreadId);
  }, [focusCommentThreadId]);

  // Open the linked thread once it is loaded: in the docked rail on desktop, inline under its
  // message on smaller screens. Declared after the session reset above so, when both run in
  // one commit, the focus wins.
  const commentsSettled = !messageComments.loading && !messageComments.refreshing;
  useEffect(() => {
    if (!pendingFocusThreadId) return;
    const thread = messageComments.comments.find(
      (candidate) => candidate.id === pendingFocusThreadId
    );
    if (thread) {
      setPendingFocusThreadId(null);
      selectMessageComments(thread.anchor.messageId, thread.id);
      return;
    }
    // Deleted, or not a thread of this session: stop waiting once the list has settled.
    if (commentsSettled) setPendingFocusThreadId(null);
  }, [commentsSettled, messageComments.comments, pendingFocusThreadId, selectMessageComments]);

  const rowState = useMemo<MessageCommentRowState>(
    () => ({
      comments: messageComments.comments,
      activeMessageId,
      focusedCommentId,
      draft,
      actions,
      onToggleMessageComments: (messageId) => {
        if (usesDesktopRail) {
          setActiveMessageId(messageId);
          setFocusedCommentId(null);
          onRequestCommentSurface?.();
          return;
        }
        setActiveMessageId((current) => (current === messageId ? null : messageId));
        setFocusedCommentId(null);
      },
      onSelectMessageComments: selectMessageComments,
      onStartComment: startComment,
      onCloseMessageComments: () => setActiveMessageId(null),
      onClearDraft: clearDraft,
      detachedDraftMessageId: draft?.quote ? draft.anchorId : null,
    }),
    [
      actions,
      activeMessageId,
      clearDraft,
      draft,
      focusedCommentId,
      messageComments.comments,
      onRequestCommentSurface,
      selectMessageComments,
      startComment,
      usesDesktopRail,
    ]
  );

  // Commented words are painted in the conversation; clicking them opens their thread. The
  // focused thread is painted strongly while it is showing: in the docked rail when that is
  // open, or on smaller screens while its message's inline thread list is expanded.
  const focusedThread = focusedCommentId
    ? (messageComments.comments.find((thread) => thread.id === focusedCommentId) ?? null)
    : null;
  const focusedShowing =
    focusedThread !== null &&
    focusedThread.anchor.messageId === activeMessageId &&
    (usesDesktopRail ? commentSurfaceOpen : true);
  const openHighlightedThread = useCallback(
    (thread: UiMessageCommentThread) => focusThread(thread.anchor.messageId, thread.id),
    [focusThread]
  );
  useCommentQuoteHighlights({
    containerRef: chatLogRef,
    threads: messageComments.comments,
    // Chat rows carry the id of the row they render as their comment anchor.
    itemIdOf: (thread) => rowIdFor?.(thread.anchor.messageId) ?? thread.anchor.messageId,
    activeThreadId: focusedShowing ? focusedCommentId : null,
    revealKey,
    onOpenThread: openHighlightedThread,
  });

  const selectionControls =
    selection && canComment ? (
      coarsePointer ? (
        <SelectionActionBar
          quote={selection.quote}
          selectionBottom={selection.rectBottom}
          onComment={() =>
            startComment({
              anchorId: selection.anchorId,
              quote: selection.quote,
            })
          }
          onDismiss={clearSelection}
        />
      ) : (
        <SelectionPopover
          x={selection.x}
          y={selection.y}
          onComment={() =>
            startComment({
              anchorId: selection.anchorId,
              quote: selection.quote,
            })
          }
        />
      )
    ) : null;

  return {
    rowState,
    selectionControls,
    selectedTextComposer:
      draft?.quote && !usesDesktopRail ? (
        <MobileSelectedTextCommentComposer
          draft={draft}
          actions={actions}
          onClearDraft={clearDraft}
        />
      ) : null,
    usesDesktopRail,
  };
}
