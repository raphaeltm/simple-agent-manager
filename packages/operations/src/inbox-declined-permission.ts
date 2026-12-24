import type { InboxActionResponse, InboxItem } from '@simple-agent-manager/shared';

import { OperationError } from './errors';
import type { OperationContext } from './types';

/**
 * A permission declined by an inbox reply: its marker is resolved and its request is gone, so
 * the archive is stamped on the reply ledger's rejection row (0279), which is all that keeps
 * the item in the inbox (`inboxItemsSql`). Tells no agent, like every archive.
 */
export async function archiveDeclinedPermission(
  ctx: OperationContext,
  item: InboxItem
): Promise<InboxActionResponse> {
  const result = await ctx.env.DATABASE.prepare(
    `UPDATE inbox_replies SET archived_at = ?
      WHERE project_id = ? AND item_ref = ? AND permission_rejected = 1 AND archived_at IS NULL`
  )
    .bind(Date.now(), item.projectId, item.ref)
    .run();
  if (!result.meta.changes)
    throw new OperationError('conflict', 'This inbox item was already answered or closed');
  return { ref: item.ref, outcome: 'archived', agentNotified: false };
}
