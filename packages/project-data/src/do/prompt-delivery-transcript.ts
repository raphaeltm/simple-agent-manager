/** Persist the existing delivery state on its own user message, including alarm-only failures. */
export function labelPromptDeliveryStateOnTranscript(sql: SqlStorage, deliveryId: string): void {
  sql.exec(
    `UPDATE chat_messages SET tool_metadata = json_set(COALESCE(tool_metadata, '{}'),
       '$.deliveryState', (SELECT delivery_state FROM session_inbox WHERE id = ?))
     WHERE id = (SELECT prompt_message_id FROM session_inbox WHERE id = ?)
       AND session_id = (SELECT target_session_id FROM session_inbox WHERE id = ?)
       AND json_valid(COALESCE(tool_metadata, '{}'))`,
    deliveryId,
    deliveryId,
    deliveryId
  );
}

/** Initial prompts have no mailbox row: scope their attachment status to the current workspace. */
export function labelInitialAttachmentDelivery(
  sql: SqlStorage,
  sessionId: string,
  workspaceId: string,
  deliveryState: 'failed' | 'queued'
): string | null {
  const rows = sql
    .exec(
      `UPDATE chat_messages SET tool_metadata = json_set(tool_metadata, '$.deliveryState', ?)
     WHERE session_id = ? AND id = (
       SELECT id FROM chat_messages WHERE session_id = ? AND role = 'user'
       ORDER BY sequence ASC LIMIT 1
     ) AND json_valid(tool_metadata)
       AND json_type(tool_metadata, '$.attachments') = 'array'
       AND json_array_length(tool_metadata, '$.attachments') > 0
       AND EXISTS (SELECT 1 FROM chat_sessions WHERE id = ? AND workspace_id = ?)
     RETURNING id`,
      deliveryState,
      sessionId,
      sessionId,
      sessionId,
      workspaceId
    )
    .toArray();
  return typeof rows[0]?.id === 'string' ? rows[0].id : null;
}
