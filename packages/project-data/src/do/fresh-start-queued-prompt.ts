import type { AgentMailboxMessage } from '@simple-agent-manager/shared';

import { parseMailboxMessageRow } from './row-schemas';

/**
 * The person's message a wake's fresh agent start should carry as its first prompt (idea
 * 01MB1T41694KACJRHEJ6ZA4E5B), or null.
 *
 * A wake that cannot resume the saved agent starts a new one, and the start needs a prompt. When a
 * person's queued message caused the wake, that message is the prompt: the start sends it with
 * its own delivery id, so the VM agent records it as handed to that turn, and this queue's later
 * submit of the same delivery is answered as a duplicate (`queuedPrompt` on the VM agent's start).
 *
 * Only the head of the chat's queue lane qualifies, in the order the delivery runner would send
 * it (`noEarlierDeliverySql` in `prompt-delivery.ts`), so a message never jumps the queue. The
 * head may already be claimed: an Instant wake runs inside the delivery attempt that carries it,
 * and the receipt makes either order safe. A head that is urgent, came from anyone but a person,
 * or has expired is left to the runner. This reads; it changes nothing.
 */
export function freshStartQueuedPrompt(
  sql: SqlStorage,
  targetSessionId: string,
  now = Date.now()
): AgentMailboxMessage | null {
  const row = sql
    .exec(
      `SELECT * FROM session_inbox INDEXED BY idx_inbox_active_target_head
        WHERE target_session_id = ? AND delivery_intent = 'queue'
          AND delivery_state IN ('queued', 'retry_wait', 'delivering')
        ORDER BY (delivery_state = 'delivering') DESC,
          CASE message_class
            WHEN 'shutdown_with_final_prompt' THEN 5 WHEN 'preempt_and_replan' THEN 4
            WHEN 'interrupt' THEN 3 WHEN 'deliver' THEN 2 WHEN 'notify' THEN 1 ELSE 0 END DESC,
          created_at, rowid
        LIMIT 1`,
      targetSessionId
    )
    .toArray()[0];
  if (!row) return null;
  let head: AgentMailboxMessage;
  try {
    head = parseMailboxMessageRow(row);
  } catch {
    return null;
  }
  if (head.senderType !== 'human' || head.messageClass !== 'deliver') return null;
  if (head.expiresAt !== null && head.expiresAt <= now) return null;
  if (!head.promptMessageId || !head.content.trim()) return null;
  return head;
}
