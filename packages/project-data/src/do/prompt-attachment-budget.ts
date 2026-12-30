import { maybeJsonRecord } from '@simple-agent-manager/worker-core';

import type { DurableExecutionConfig } from './durable-execution-config';

/** Private inbox bookkeeping: stripped at every acceptance and mailbox serialization boundary. */
export const ATTACHMENT_TRANSFER_BUDGET_KEY = '__samAttachmentTransferBudget';

/** Distinct from a stale claim: the adapter must record a terminal file result. */
export class AttachmentTransferBudgetExhausted extends Error {
  readonly permanent = true;
  constructor() {
    super('Attachment transfer maximum attempts exceeded');
    this.name = 'AttachmentTransferBudgetExhausted';
  }
}

export function withoutAttachmentTransferBudget(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!metadata) return null;
  const clean = { ...metadata };
  delete clean[ATTACHMENT_TRANSFER_BUDGET_KEY];
  return clean;
}

function metadataRecord(raw: unknown): Record<string, unknown> {
  try {
    return maybeJsonRecord(typeof raw === 'string' ? JSON.parse(raw) : raw) ?? {};
  } catch {
    return {};
  }
}

function budgetFrom(metadata: Record<string, unknown>): {
  attempts: number;
  attemptId: string | null;
} {
  const value = maybeJsonRecord(metadata[ATTACHMENT_TRANSFER_BUDGET_KEY]);
  return value &&
    typeof value.attempts === 'number' &&
    Number.isSafeInteger(value.attempts) &&
    value.attempts >= 0 &&
    (value.attemptId === null ||
      (typeof value.attemptId === 'string' && value.attemptId.length > 0))
    ? { attempts: value.attempts, attemptId: value.attemptId }
    : { attempts: 0, attemptId: null };
}

/** The SQL equivalent of budgetFrom, scoped to this claim's actual human file preparation. */
export const CURRENT_ATTACHMENT_TRANSFER_ATTEMPTS_SQL = `CASE WHEN
  source_kind IN ('user_followup', 'inbox_reply') AND sender_type = 'human' AND json_valid(metadata)
  THEN CASE WHEN json_type(metadata, '$.attachments') = 'array'
    AND json_array_length(metadata, '$.attachments') > 0
    AND json_type(metadata, '$.__samAttachmentTransferBudget.attempts') = 'integer'
    AND json_extract(metadata, '$.__samAttachmentTransferBudget.attempts') BETWEEN 0 AND 9007199254740991
    AND json_type(metadata, '$.__samAttachmentTransferBudget.attemptId') = 'text'
    AND json_extract(metadata, '$.__samAttachmentTransferBudget.attemptId') = attempt_id
    THEN json_extract(metadata, '$.__samAttachmentTransferBudget.attempts') ELSE 0 END ELSE 0 END`;

/** Called before R2 and before each upload. One claim spends one slot; later calls only renew. */
export function beginOrRenewAttachmentTransfer(
  sql: SqlStorage,
  deliveryId: string,
  attemptId: string,
  config: DurableExecutionConfig,
  leaseUntil: number
): boolean {
  const row = sql
    .exec(
      `SELECT metadata, source_kind, sender_type FROM session_inbox
    WHERE id=? AND delivery_state='delivering' AND attempt_id=? AND prompt_delivery_phase='preparing'`,
      deliveryId,
      attemptId
    )
    .toArray()[0];
  if (!row) return false;
  const metadata = metadataRecord(row.metadata);
  const files =
    (row.source_kind === 'user_followup' || row.source_kind === 'inbox_reply') &&
    row.sender_type === 'human' &&
    Array.isArray(metadata.attachments) &&
    metadata.attachments.length > 0;
  if (files) {
    const previous = budgetFrom(metadata);
    if (previous.attemptId !== attemptId) {
      if (previous.attempts >= config.maxAttempts) throw new AttachmentTransferBudgetExhausted();
      metadata[ATTACHMENT_TRANSFER_BUDGET_KEY] = { attempts: previous.attempts + 1, attemptId };
    }
  }
  return (
    sql.exec(
      `UPDATE session_inbox SET metadata=?, next_attempt_at=MAX(COALESCE(next_attempt_at,0),?)
    WHERE id=? AND delivery_state='delivering' AND attempt_id=? AND prompt_delivery_phase='preparing'`,
      files ? JSON.stringify(metadata) : typeof row.metadata === 'string' ? row.metadata : null,
      leaseUntil,
      deliveryId,
      attemptId
    ).rowsWritten > 0
  );
}

/**
 * A positively recorded precondition deferral releases only its own active slot.
 * The caller commits this metadata together with its retry state, so a failed result
 * write cannot erase a lost attempt. Earlier lost slots survive with a null marker.
 */
export function attachmentMetadataAfterDeferral(raw: unknown, attemptId: string): string | null {
  const metadata = metadataRecord(raw);
  const previous = budgetFrom(metadata);
  if (previous.attemptId !== attemptId || previous.attempts === 0) return null;
  if (previous.attempts === 1) delete metadata[ATTACHMENT_TRANSFER_BUDGET_KEY];
  else
    metadata[ATTACHMENT_TRANSFER_BUDGET_KEY] = { attempts: previous.attempts - 1, attemptId: null };
  return JSON.stringify(metadata);
}

/** Only positive completion of the whole file batch releases its failure budget. */
export function finishAttachmentTransfer(
  sql: SqlStorage,
  deliveryId: string,
  attemptId: string
): boolean {
  const row = sql
    .exec(
      `SELECT metadata FROM session_inbox WHERE id=? AND delivery_state='delivering'
    AND attempt_id=? AND prompt_delivery_phase='preparing'`,
      deliveryId,
      attemptId
    )
    .toArray()[0];
  if (!row) return false;
  const metadata = metadataRecord(row.metadata);
  delete metadata[ATTACHMENT_TRANSFER_BUDGET_KEY];
  return (
    sql.exec(
      `UPDATE session_inbox SET metadata=? WHERE id=? AND delivery_state='delivering'
    AND attempt_id=? AND prompt_delivery_phase='preparing'`,
      JSON.stringify(metadata),
      deliveryId,
      attemptId
    ).rowsWritten > 0
  );
}

export function currentAttachmentTransferAttempts(
  sql: SqlStorage,
  deliveryId: string,
  attemptId: string
): number {
  const row = sql
    .exec(
      `SELECT ${CURRENT_ATTACHMENT_TRANSFER_ATTEMPTS_SQL} AS attempts FROM session_inbox
    WHERE id=? AND delivery_state='delivering' AND attempt_id=?`,
      deliveryId,
      attemptId
    )
    .toArray()[0];
  return typeof row?.attempts === 'number' ? row.attempts : 0;
}
