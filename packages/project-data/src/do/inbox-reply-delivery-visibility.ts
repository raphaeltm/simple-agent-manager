/** D1-only inbox reads use this fail-open projection of canonical receipt outcomes. */
import { createModuleLogger } from '@simple-agent-manager/worker-core';

import { resolveDurableExecutionConfig } from './durable-execution-config';
import { getMessage } from './mailbox';
import type { Env } from './types';

const log = createModuleLogger('project_data.inbox_reply_visibility');

/** Call after the canonical mutation commits, never from inside its transaction. */
export async function syncInboxReplyDeliveryVisibility(
  sql: SqlStorage,
  env: Env,
  projectId: string | null,
  deliveryIds: string[]
): Promise<void> {
  if (!projectId || deliveryIds.length === 0) return;
  try {
    // Snapshot synchronously: later awaits cannot change which canonical verdict we project.
    const statements: D1PreparedStatement[] = [];
    for (const id of new Set(deliveryIds)) {
      try {
        // getMessage isolates malformed rows itself; isolate read/preparation failures too so
        // a single delivery cannot discard the valid projections before and after it.
        const message = getMessage(sql, id);
        if (message?.sourceKind !== 'inbox_reply' || typeof message.metadata?.inboxRef !== 'string')
          continue;
        const delivered = ['delivered', 'acked'].includes(message.deliveryState);
        if (!delivered && !['failed', 'expired', 'ambiguous'].includes(message.deliveryState))
          continue;
        statements.push(
          env.DATABASE.prepare(
            `UPDATE inbox_replies SET delivery_state = ?
        WHERE project_id = ? AND item_ref = ? AND message_id = ? AND delivery_state = 'pending'`
          ).bind(delivered ? 'delivered' : 'failed', projectId, message.metadata.inboxRef, id)
        );
      } catch (error) {
        log.warn('inbox.reply_delivery_projection_row_skipped', {
          projectId,
          deliveryId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const batchSize = resolveDurableExecutionConfig(env).maxCandidatesPerAlarm;
    for (let offset = 0; offset < statements.length; offset += batchSize) {
      await env.DATABASE.batch(statements.slice(offset, offset + batchSize));
    }
  } catch (error) {
    // Lost projection leaves a pending reply visible after the bounded wait, never hidden forever.
    log.warn('inbox.reply_delivery_projection_failed', {
      projectId,
      deliveryCount: deliveryIds.length,
      errorName: error instanceof Error ? error.name : 'Error',
    });
  }
}
