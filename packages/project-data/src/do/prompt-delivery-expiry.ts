/**
 * Deliveries whose deadline passed while a person or a wake still waits on them. The expiry
 * sweep (`expireDuePromptDeliveries`) reads these before it marks the rows expired, so a chat can
 * say what was lost.
 */
export interface ExpiredWakeDelivery {
  deliveryId: string;
  targetSessionId: string;
  sourceTaskId: string | null;
  lastError: string | null;
  terminalReason: string;
  /** `human` for a person's message, which a provider-limit hold keeps rather than expires. */
  senderType: string;
  /** The chat was not asleep: a person's message never reached its agent, and no wake failed. */
  awake: boolean;
  /**
   * The message was being handed to the VM, or a receipt retry still cannot confirm it
   * (`submitting`, or a legacy phase): the agent may have started it.
   */
  maybeStarted: boolean;
}

export function listExpiringWakeDeliveries(sql: SqlStorage, now: number): ExpiredWakeDelivery[] {
  return sql
    .exec(
      `SELECT inbox.id AS delivery_id,
              inbox.target_session_id,
              inbox.source_task_id,
              inbox.last_error,
              inbox.sender_type,
              inbox.delivery_state,
              inbox.prompt_delivery_phase,
              session.status AS session_status,
              'ttl_expired' AS terminal_reason
         FROM session_inbox inbox INDEXED BY idx_inbox_active_expiry
         JOIN chat_sessions session ON session.id = inbox.target_session_id
        WHERE inbox.delivery_state IN ('queued', 'retry_wait', 'delivering')
          AND inbox.expires_at IS NOT NULL
          AND inbox.expires_at <= ?
          AND inbox.source_kind IN ('user_followup', 'inbox_reply', 'parent_wakeup', 'project_event_wake', 'github_trigger', 'scheduled_action', 'operations_decision', 'secret_request', 'inbox_ask', 'checkpoint_continuation')
          AND (session.status = 'sleeping'
            OR (session.status = 'active' AND inbox.sender_type = 'human'))`,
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
      awake: row.session_status === 'active',
      maybeStarted:
        (row.delivery_state === 'delivering' || row.delivery_state === 'retry_wait') &&
        row.prompt_delivery_phase !== 'preparing',
    }));
}
