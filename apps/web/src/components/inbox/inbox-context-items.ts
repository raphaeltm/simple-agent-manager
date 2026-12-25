import type { ConversationItem } from '@simple-agent-manager/acp-client';
import type { InboxContextMessage } from '@simple-agent-manager/shared';

import type { ChatMessageResponse } from '../../lib/api';
import { chatMessagesToConversationItems } from '../project-message-view/types';

/** One message of an item's Context, as the chat's renderer takes it. */
export interface ContextTurn {
  key: string;
  item: ConversationItem;
  /** The server returned only the start of the message. */
  truncated: boolean;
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
  return messages.flatMap((message) => {
    const row: ChatMessageResponse = {
      id: message.id,
      sessionId,
      role: message.role,
      content: message.truncated ? `${message.content}…` : message.content,
      toolMetadata: message.toolMetadata ?? null,
      createdAt: message.createdAt,
      origin: message.origin === 'system' ? 'system' : null,
    };
    // One message at a time. The converter joins neighbouring agent rows into one reply (they
    // are stored in chunks), and here two whole replies are neighbours whenever only tool runs
    // sat between them.
    return chatMessagesToConversationItems([row]).map((item) => ({
      key: message.id,
      item,
      truncated: message.truncated,
    }));
  });
}
