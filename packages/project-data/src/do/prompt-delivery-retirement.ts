import type { DurableExecutionConfig } from './durable-execution-config';
import { PROMPT_DELIVERY_LEASE_DEADLINE_SQL } from './prompt-delivery-lease';
import { labelPromptDeliveryStateOnTranscript } from './prompt-delivery-transcript';

// Frozen SQL syntax only; caller values are always bound parameters.
const POSSIBLE_PROMPT_SEND_SQL = `delivery_state IN ('delivering', 'retry_wait')
    AND prompt_delivery_phase IS NOT 'preparing'`;

export function expireDuePromptDeliveries(
  sql: SqlStorage,
  config: DurableExecutionConfig,
  now = Date.now(),
  onRetired?: (deliveryId: string) => void
): {
  expired: number;
  failed: number;
  expiredWakeFailures: ExpiredWakeDelivery[];
} {
  const expiredWakeFailures = listExpiringWakeDeliveries(sql, now);
  // TTL cannot prove non-delivery after a possible send, including legacy unknown phases.
  // A retry after an inconclusive receipt lookup must preserve that uncertainty too.
  const expired = sql
    .exec(
      `UPDATE session_inbox INDEXED BY idx_inbox_active_expiry
     SET delivery_state = CASE WHEN ${POSSIBLE_PROMPT_SEND_SQL} THEN 'ambiguous' ELSE 'expired' END,
         terminal_reason = 'ttl_expired',
         last_error = CASE WHEN ${POSSIBLE_PROMPT_SEND_SQL}
           THEN 'Prompt receipt could not be confirmed before delivery TTL expired'
           ELSE COALESCE(last_error, 'Prompt delivery TTL expired') END
     WHERE delivery_state IN ('queued', 'retry_wait', 'delivering')
       AND expires_at IS NOT NULL
       AND expires_at <= ? RETURNING id, delivery_state`,
      now
    )
    .toArray();
  const exhausted = sql
    .exec(
      `UPDATE session_inbox INDEXED BY idx_inbox_pending_attempts
     SET delivery_state = CASE WHEN ${POSSIBLE_PROMPT_SEND_SQL} THEN 'ambiguous' ELSE 'failed' END,
         terminal_reason = 'max_attempts_exceeded',
         last_error = CASE WHEN ${POSSIBLE_PROMPT_SEND_SQL}
           THEN 'Prompt receipt could not be confirmed after maximum attempts'
           ELSE COALESCE(last_error, 'Prompt delivery maximum attempts exceeded') END
     WHERE delivery_state IN ('queued', 'retry_wait')
       AND delivery_attempts >= ? RETURNING id, delivery_state`,
      config.maxAttempts
    )
    .toArray();
  const failed = exhausted.filter((row) => row.delivery_state === 'failed');
  const ambiguous = exhausted.filter((row) => row.delivery_state === 'ambiguous');
  // Only preparation proves no prompt could have started. A possible-send claim exhausts
  // as ambiguous: never claim failure or blindly replay a prompt whose receipt is unknown.
  const abandoned = sql
    .exec(
      `UPDATE session_inbox SET delivery_state = CASE WHEN prompt_delivery_phase = 'preparing' THEN 'failed' ELSE 'ambiguous' END,
       terminal_reason = 'max_attempts_exceeded',
       last_error = CASE WHEN prompt_delivery_phase = 'preparing'
         THEN 'File or prompt preparation ended without recording a result'
         ELSE 'Prompt receipt could not be confirmed after maximum attempts' END,
       next_attempt_at = NULL
     WHERE delivery_state = 'delivering'
       AND delivery_attempts >= ? AND attempt_started_at IS NOT NULL
       AND ${PROMPT_DELIVERY_LEASE_DEADLINE_SQL} <= ? RETURNING id, delivery_state`,
      config.maxAttempts,
      config.receiptTimeoutMs,
      now
    )
    .toArray();
  failed.push(...abandoned.filter((row) => row.delivery_state === 'failed'));
  ambiguous.push(...abandoned.filter((row) => row.delivery_state === 'ambiguous'));
  if (expired.length + failed.length + ambiguous.length > 0) {
    sql.exec(`DELETE FROM prompt_delivery_target_backoff
      WHERE NOT EXISTS (SELECT 1 FROM session_inbox INDEXED BY idx_inbox_active_target_head
        WHERE target_session_id = prompt_delivery_target_backoff.target_session_id
          AND delivery_state IN ('queued', 'retry_wait', 'delivering'))`);
  }
  for (const row of [...expired, ...failed, ...ambiguous]) {
    labelPromptDeliveryStateOnTranscript(sql, String(row.id));
    onRetired?.(String(row.id));
  }
  const definitelyExpired = new Set(
    expired.filter((row) => row.delivery_state === 'expired').map((row) => String(row.id))
  );
  return {
    expired: expired.length,
    failed: failed.length,
    expiredWakeFailures: expiredWakeFailures.filter((row) => definitelyExpired.has(row.deliveryId)),
  };
}

export interface ExpiredWakeDelivery {
  deliveryId: string;
  targetSessionId: string;
  sourceTaskId: string | null;
  lastError: string | null;
  terminalReason: string;
  /** `human` for a person's message, which a provider-limit hold keeps rather than expires. */
  senderType: string;
}

function listExpiringWakeDeliveries(sql: SqlStorage, now: number): ExpiredWakeDelivery[] {
  return sql
    .exec(
      `SELECT inbox.id AS delivery_id,
              inbox.target_session_id,
              inbox.source_task_id,
              inbox.last_error,
              inbox.sender_type,
              'ttl_expired' AS terminal_reason
         FROM session_inbox inbox INDEXED BY idx_inbox_active_expiry
         JOIN chat_sessions session ON session.id = inbox.target_session_id
        WHERE inbox.delivery_state IN ('queued', 'retry_wait', 'delivering')
          AND inbox.expires_at IS NOT NULL
          AND inbox.expires_at <= ?
          AND inbox.source_kind IN ('user_followup', 'inbox_reply', 'parent_wakeup', 'project_event_wake', 'github_trigger', 'scheduled_action', 'operations_decision', 'secret_request', 'inbox_ask', 'checkpoint_continuation')
          AND session.status = 'sleeping'`,
      now
    )
    .toArray()
    .map((row) => ({
      deliveryId: String(row.delivery_id),
      targetSessionId: String(row.target_session_id),
      sourceTaskId: typeof row.source_task_id === 'string' ? row.source_task_id : null,
      lastError: typeof row.last_error === 'string' ? row.last_error : null,
      terminalReason: String(row.terminal_reason),
      senderType: String(row.sender_type),
    }));
}
