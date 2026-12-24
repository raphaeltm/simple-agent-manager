import type { InboxActionResponse, InboxItem } from '@simple-agent-manager/shared';

import { OperationError } from './errors';
import type { OperationContext } from './types';

/**
 * Stamps `archived_at` on a permission's reply-ledger rejection rows (0279): the only thing that
 * keeps a permission declined by an inbox reply in the inbox (`inboxItemsSql`). Returns how many
 * rows it stamped.
 */
export async function stampDeclinedPermissionArchive(
  ctx: OperationContext,
  item: InboxItem
): Promise<number> {
  const result = await ctx.env.DATABASE.prepare(
    `UPDATE inbox_replies SET archived_at = ?
      WHERE project_id = ? AND item_ref = ? AND permission_rejected = 1 AND archived_at IS NULL`
  )
    .bind(Date.now(), item.projectId, item.ref)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * A permission declined by an inbox reply: its marker is resolved and its request is gone, so
 * archiving it is the ledger stamp alone. Tells no agent, like every archive.
 */
export async function archiveDeclinedPermission(
  ctx: OperationContext,
  item: InboxItem
): Promise<InboxActionResponse> {
  if (!(await stampDeclinedPermissionArchive(ctx, item)))
    throw new OperationError('conflict', 'This inbox item was already answered or closed');
  return { ref: item.ref, outcome: 'archived', agentNotified: false };
}
