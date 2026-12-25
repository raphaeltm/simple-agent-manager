import type { InboxActionResponse, InboxItem } from '@simple-agent-manager/shared';

import { OperationError } from './errors';
import type { OperationContext } from './types';

/**
 * Stamps `archived_at` on a permission's reply-ledger rejection rows (0280): the only thing that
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
 * Whether the permission has reply-ledger rejection rows: any, or only those not yet archived.
 * `requireActable` admits an archive (or a reply) to a declined permission on it.
 */
export async function hasDeclinedPermissionRows(
  ctx: Pick<OperationContext, 'env'>,
  projectId: string,
  ref: string,
  unarchivedOnly: boolean
): Promise<boolean> {
  const row = await ctx.env.DATABASE.prepare(
    `SELECT 1 AS ok FROM inbox_replies WHERE project_id = ? AND item_ref = ?
      AND permission_rejected = 1 ${unarchivedOnly ? 'AND archived_at IS NULL' : ''} LIMIT 1`
  )
    .bind(projectId, ref)
    .first();
  return row !== null;
}

/**
 * After a live permission's interaction archive: a decline sent by reply may still be settling,
 * and its ledger row must not outlive the archive. Stamping nothing succeeds when nothing was
 * declined by reply, and is a conflict when every row is already archived: a concurrent archive
 * of the settled decline finished first.
 */
export async function closeSettlingDecline(ctx: OperationContext, item: InboxItem): Promise<void> {
  if (await stampDeclinedPermissionArchive(ctx, item)) return;
  if (await hasDeclinedPermissionRows(ctx, item.projectId, item.ref, false))
    throw new OperationError('conflict', 'This inbox item was already answered or closed');
}

/**
 * A permission declined by an inbox reply whose request is gone (status `done`), or whose
 * interaction archive committed while the ledger stamp did not (status `archived`, rows still
 * unarchived): archiving it is the ledger stamp alone. Tells no agent, like every archive.
 */
export async function archiveDeclinedPermission(
  ctx: OperationContext,
  item: InboxItem
): Promise<InboxActionResponse> {
  if (!(await stampDeclinedPermissionArchive(ctx, item)))
    throw new OperationError('conflict', 'This inbox item was already answered or closed');
  return { ref: item.ref, outcome: 'archived', agentNotified: false };
}
