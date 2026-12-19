import { DEFAULT_INBOX_REPLY_DELIVERY_WAIT_MINUTES } from './inbox-settings-definition';

/** Shared D1 visibility contract; an unacknowledged reservation alone is not delivery. */
export function inboxWithAgentSql(
  project: string,
  ref: string,
  pendingSince = Date.now() - DEFAULT_INBOX_REPLY_DELIVERY_WAIT_MINUTES * 60_000
): string {
  return `(EXISTS (SELECT 1 FROM inbox_replies delivered
    WHERE delivered.project_id = ${project} AND delivered.item_ref = ${ref}
      AND delivered.agent_acted_at IS NULL )
    AND NOT EXISTS (SELECT 1 FROM inbox_replies undelivered
      WHERE undelivered.project_id = ${project} AND undelivered.item_ref = ${ref}
        AND undelivered.agent_acted_at IS NULL AND (undelivered.delivery_state = 'failed' OR
          (undelivered.delivery_state = 'pending' AND undelivered.replied_at <= ${Math.floor(pendingSince)}))))`;
}

/** Worst outstanding delivery, independent of which reply was newest or handled first. */
export function inboxPendingDeliverySql(project: string, ref: string): string {
  return `(SELECT delivery_state FROM inbox_replies pending
    WHERE pending.project_id = ${project} AND pending.item_ref = ${ref}
      AND pending.agent_acted_at IS NULL
    ORDER BY CASE pending.delivery_state WHEN 'failed' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
      pending.id LIMIT 1)`;
}
