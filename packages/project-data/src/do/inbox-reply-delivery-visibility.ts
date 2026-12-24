/** D1-only inbox reads use this fail-open projection of canonical receipt outcomes. */
import { createModuleLogger, signalInboxChanged } from '@simple-agent-manager/worker-core';

import { resolveDurableExecutionConfig } from './durable-execution-config';
import { getMessage } from './mailbox';
import type { Env } from './types';

const log = createModuleLogger('project_data.inbox_reply_visibility');

function prepareInboxReplyVisibility(
  sql: SqlStorage,
  env: Env,
  projectId: string,
  deliveryId: string
): D1PreparedStatement | null {
  try {
    // getMessage isolates malformed rows itself; isolate read/preparation failures too so
    // a single delivery cannot discard the valid projections before and after it.
    const message = getMessage(sql, deliveryId);
    if (message?.sourceKind !== 'inbox_reply' || typeof message.metadata?.inboxRef !== 'string')
      return null;
    const delivered = ['delivered', 'acked'].includes(message.deliveryState);
    if (!delivered && !['failed', 'expired', 'ambiguous'].includes(message.deliveryState))
      return null;
    // A failed reply puts the item back in the person's Needs you: return who, to tell them.
    return env.DATABASE.prepare(
      `UPDATE inbox_replies SET delivery_state = ?
        WHERE project_id = ? AND item_ref = ? AND message_id = ? AND delivery_state = 'pending'
        RETURNING CASE WHEN delivery_state = 'failed' THEN user_id END AS returned_to`
    ).bind(delivered ? 'delivered' : 'failed', projectId, message.metadata.inboxRef, deliveryId);
  } catch (error) {
    log.warn('inbox.reply_delivery_projection_row_skipped', {
      projectId,
      deliveryId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Call after the canonical mutation commits, never from inside its transaction. */
export async function syncInboxReplyDeliveryVisibility(
  sql: SqlStorage,
  env: Env,
  projectId: string | null,
  deliveryIds: string[]
): Promise<void> {
  if (!projectId || deliveryIds.length === 0) return;
  const returnedTo = new Set<string>();
  try {
    // Snapshot synchronously: later awaits cannot change which canonical verdict we project.
    const statements: D1PreparedStatement[] = [];
    for (const id of new Set(deliveryIds)) {
      const statement = prepareInboxReplyVisibility(sql, env, projectId, id);
      if (statement) statements.push(statement);
    }
    const batchSize = resolveDurableExecutionConfig(env).maxCandidatesPerAlarm;
    for (let offset = 0; offset < statements.length; offset += batchSize) {
      // Deliberately await each bounded batch: one D1 request in flight applies backpressure
      // during mass expiry/cancellation instead of issuing a burst proportional to queue size.
      const results = await env.DATABASE.batch<{ returned_to: unknown }>(
        statements.slice(offset, offset + batchSize)
      );
      for (const result of results)
        for (const row of result.results ?? [])
          if (typeof row.returned_to === 'string') returnedTo.add(row.returned_to);
    }
  } catch (error) {
    // Lost projection leaves a pending reply visible after the bounded wait, never hidden forever.
    log.warn('inbox.reply_delivery_projection_failed', {
      projectId,
      deliveryCount: deliveryIds.length,
      errorName: error instanceof Error ? error.name : 'Error',
    });
  } finally {
    // Batches that committed before a failure stay committed, and a retry no longer returns
    // their rows: tell those people now. One RPC per person, not awaited.
    if (returnedTo.size > 0) void signalInboxChanged(env.NOTIFICATION, returnedTo, projectId);
  }
}
