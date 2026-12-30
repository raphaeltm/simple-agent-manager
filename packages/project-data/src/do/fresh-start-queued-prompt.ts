import { type AgentMailboxMessage, answersPermissionRequest } from '@simple-agent-manager/shared';
import { createModuleLogger } from '@simple-agent-manager/worker-core';

import { UNISSUED_PROMPT_DELIVERY_SQL } from './prompt-delivery-cancellation';
import { parseMailboxMessageRow } from './row-schemas';
import { senderLacksSessionAccess } from './session-access-expiry';

const log = createModuleLogger('project_data.fresh_start_queued_prompt');

/**
 * The person's message a wake's fresh agent start should carry as its first prompt (idea
 * 01MB1T41694KACJRHEJ6ZA4E5B), or null.
 *
 * A wake that cannot resume the saved agent starts a new one, and the start needs a prompt. When a
 * person's queued message caused the wake, that message is the prompt: the start sends it with
 * its own delivery id. The VM agent claims the delivery when the fresh agent admits the prompt, and
 * this queue's submit of it is refused as not ready before that and answered as a duplicate after
 * (`queuedPrompt` on the VM agent's start).
 *
 * Only the head of the chat's queue lane qualifies, in the order the delivery runner would send
 * it (`noEarlierDeliverySql` in `prompt-delivery.ts`), so a message never jumps the queue. The
 * head may already be claimed: an Instant wake runs inside the delivery attempt that carries it,
 * and the receipt makes either order safe. The head is left to the runner when it is urgent, came
 * from anyone but a person, or has expired; when it may already have been sent (past `preparing`),
 * since only the runner's reconcile can tell; when its sender may no longer wake this chat (the
 * runner's own `senderLacksSessionAccess` fence); and when it carries attachments, which the runner
 * copies into the workspace only as part of its own submit. This reads; it changes nothing.
 */
export function freshStartQueuedPrompt(
  sql: SqlStorage,
  targetSessionId: string,
  now = Date.now()
): AgentMailboxMessage | null {
  const row = sql
    .exec(
      `SELECT *, (${UNISSUED_PROMPT_DELIVERY_SQL}) AS fresh_start_unissued
        FROM session_inbox INDEXED BY idx_inbox_active_target_head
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
  if (!row || Number(row.fresh_start_unissued) !== 1) return null;
  let head: AgentMailboxMessage;
  try {
    head = parseMailboxMessageRow(row);
  } catch (error) {
    // The wake falls back to its own prompt (rule 50). The runner skips the same row when it claims
    // (`prompt_delivery.claim_row_skipped`), so the message is not delivered either way.
    log.warn('row_skipped', {
      targetSessionId,
      messageId: typeof row.id === 'string' ? row.id : null,
      error: error instanceof Error ? error.message : String(error),
      action: 'fallback_prompt',
    });
    return null;
  }
  if (head.senderType !== 'human' || head.messageClass !== 'deliver') return null;
  if (head.expiresAt !== null && head.expiresAt <= now) return null;
  if (!head.promptMessageId || !head.content.trim()) return null;
  const attachments = head.metadata?.attachments;
  if (Array.isArray(attachments) && attachments.length > 0) return null;
  // Checked against its request before it is sent (`prepareInboxReply` in the API's VM adapter).
  if (answersPermissionRequest(head)) return null;
  if (senderLacksSessionAccess(sql, head, now)) return null;
  return head;
}
