import type { ConversationItem } from '@simple-agent-manager/acp-client';
import type { InboxContextMessage } from '@simple-agent-manager/shared';

import type { ChatMessageResponse } from '../../lib/api';
import { noticeOf } from '../project-message-view/sam-notice/notice-items';
import { chatMessagesToConversationItems } from '../project-message-view/types';
import { withoutCutOffAttachedFilesList } from '../sent-attachments/attached-files-text';

/** One message of an item's Context, as the chat's renderer takes it. */
export interface ContextTurn {
  key: string;
  /**
   * Null when the message cannot be drawn here: what the chat stored beside it was left out
   * for size, or never came (an API older than this app), and without that a message SAM
   * delivered, or one a teammate sent, would be drawn as the reader's own.
   */
  item: ConversationItem | null;
  /** The server returned only the start of the message. */
  truncated: boolean;
  /** Who is speaking, for a screen reader. Null where the row already says so itself. */
  speaker: 'agent' | 'person' | null;
}

function speakerOf(item: ConversationItem): ContextTurn['speaker'] {
  if (item.kind === 'agent_message') return 'agent';
  if (item.kind !== 'user_message') return null;
  // A notice and a folded SAM prompt name themselves; a teammate's message carries their name.
  if (noticeOf(item) || item.origin === 'system' || item.attribution) return null;
  return 'person';
}

/**
 * A message returned in part. Its text ends where the server cut it, unless the cut landed
 * inside the list of workspace paths the agent's copy ends in: that list is never shown, so
 * once it is known to be this message's own list the person's words are all there and nothing
 * is missing.
 */
function cutOff(item: ConversationItem): { item: ConversationItem; truncated: boolean } {
  if (item.kind === 'user_message') {
    const { text, complete } = withoutCutOffAttachedFilesList(item.text, item.attachments?.files);
    if (complete) return { item: { ...item, text }, truncated: false };
    return { item: { ...item, text: `${text}…` }, truncated: true };
  }
  if (item.kind === 'agent_message') {
    return { item: { ...item, text: `${item.text}…` }, truncated: true };
  }
  return { item, truncated: true };
}

/**
 * The app's read states what the chat stored beside every user-role message, `null` when there
 * is nothing (`userMessageMetadata`, `packages/project-data`). A message that arrives with no
 * statement at all came from an API that does not send it yet, and who wrote it is not known.
 */
function sentWithoutItsRecord(message: InboxContextMessage): boolean {
  return message.role === 'user' && message.toolMetadata === undefined;
}

/**
 * Context messages as the chat's own conversation items, through the chat's own converter, so a
 * message SAM delivered, a prompt SAM injected and the files sent with a message are told apart
 * here exactly as they are in the chat.
 */
export function contextTurns(
  messages: readonly InboxContextMessage[],
  sessionId: string
): ContextTurn[] {
  return messages.flatMap((message): ContextTurn[] => {
    if (message.toolMetadataOmitted || sentWithoutItsRecord(message)) {
      return [{ key: message.id, item: null, truncated: message.truncated, speaker: null }];
    }
    const row: ChatMessageResponse = {
      id: message.id,
      sessionId,
      role: message.role,
      content: message.content,
      toolMetadata: message.toolMetadata ?? null,
      createdAt: message.createdAt,
      origin: message.origin === 'system' ? 'system' : null,
    };
    // One message at a time. The converter joins neighbouring agent rows into one reply (they
    // are stored in chunks), and here two whole replies are neighbours whenever only tool runs
    // sat between them.
    return chatMessagesToConversationItems([row]).map((converted) => {
      const { item, truncated } = message.truncated
        ? cutOff(converted)
        : { item: converted, truncated: false };
      return { key: message.id, item, truncated, speaker: speakerOf(item) };
    });
  });
}
