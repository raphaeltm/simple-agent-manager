import { type AgentMailboxMessage, ATTACHMENT_DEFAULTS } from '@simple-agent-manager/shared';

import type { DurableExecutionConfig } from './durable-execution-config';

/**
 * next_attempt_at is next-claim eligibility, including while preparing files. Older claims
 * left a past retry time there, so the original receipt lease remains the minimum.
 */
export const PROMPT_DELIVERY_LEASE_DEADLINE_SQL =
  'MAX(COALESCE(next_attempt_at, 0), attempt_started_at + ?)';

export function promptPreparationLeaseMs(
  message: AgentMailboxMessage,
  config: DurableExecutionConfig
): number {
  const raw = message.metadata?.attachments;
  const files =
    (message.sourceKind === 'user_followup' || message.sourceKind === 'inbox_reply') &&
    Array.isArray(raw)
      ? raw.length
      : 0;
  if (files === 0) return config.receiptTimeoutMs;
  return Math.max(
    config.receiptTimeoutMs,
    config.backgroundTimeoutMs +
      files * (config.attachmentTransferTimeoutMs ?? ATTACHMENT_DEFAULTS.TRANSFER_TIMEOUT_MS)
  );
}

/** Renew only the current preparation claim, after R2 validation/read and before upload. */
export function renewPromptAttachmentLease(
  sql: SqlStorage,
  deliveryId: string,
  attemptId: string,
  config: DurableExecutionConfig,
  now = Date.now()
): boolean {
  const budget =
    config.backgroundTimeoutMs +
    (config.attachmentTransferTimeoutMs ?? ATTACHMENT_DEFAULTS.TRANSFER_TIMEOUT_MS);
  return (
    sql.exec(
      `UPDATE session_inbox
    SET next_attempt_at = MAX(COALESCE(next_attempt_at, 0), ?)
    WHERE id = ? AND delivery_state = 'delivering'
      AND attempt_id = ? AND prompt_delivery_phase = 'preparing'`,
      now + budget,
      deliveryId,
      attemptId
    ).rowsWritten > 0
  );
}
