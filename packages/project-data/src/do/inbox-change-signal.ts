/**
 * Tell people whose inbox just changed through the session summary sync to refetch it.
 *
 * Attention items (a permission request, an agent waiting on input) are read from
 * `session_summaries.attention_json` in D1 (`listInbox` in `packages/operations`), which this
 * DO writes on a debounce (`DO_SUMMARY_SYNC_DEBOUNCE_MS`). The notification sent when the marker
 * is created reaches the browser before that write, so its refetch can miss the item. Signalling
 * after the D1 batch lands closes that gap.
 *
 * Only delta syncs signal (a backfill rewrites old rows nobody is waiting on), and only for
 * markers created or resolved since the previous sync. Overlapping watermarks can signal a
 * session twice; a repeat costs one debounced refetch in an open inbox and nothing otherwise.
 */
import { createModuleLogger } from '@simple-agent-manager/worker-core';

import type { Env } from './types';

const log = createModuleLogger('inbox_change_signal');

/** The one NotificationService method this package calls (`apps/api` owns the class). */
interface InboxSignalTarget {
  signalInboxChanged(projectId: string | null): Promise<void>;
}

/**
 * Owners of sessions whose attention markers were created or resolved at or after the bound
 * (binds: since, since). Each half of the UNION stays on its marker index; a single
 * `IN (... UNION ...)` form scans the marker table instead.
 */
export const ATTENTION_CHANGED_OWNERS_SQL = `SELECT s.created_by_user_id AS user_id
  FROM session_attention_markers m JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.created_at >= ? AND s.created_by_user_id IS NOT NULL
  UNION
  SELECT s.created_by_user_id FROM session_attention_markers m
  JOIN chat_sessions s ON s.id = m.session_id
  WHERE m.resolved_at >= ? AND s.created_by_user_id IS NOT NULL`;

export function attentionChangedOwners(sql: SqlStorage, since: number): string[] {
  return sql
    .exec(ATTENTION_CHANGED_OWNERS_SQL, since, since)
    .toArray()
    .map((row) => row.user_id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** One RPC per owner to their NotificationService. Never throws. */
export async function signalInboxOwners(
  env: Pick<Env, 'NOTIFICATION'>,
  projectId: string,
  userIds: readonly string[]
): Promise<void> {
  const ns = env.NOTIFICATION;
  if (!ns || userIds.length === 0) return;
  await Promise.all(
    userIds.map(async (userId) => {
      try {
        const stub = ns.get(ns.idFromName(userId)) as unknown as InboxSignalTarget;
        await stub.signalInboxChanged(projectId);
      } catch (error) {
        log.warn('inbox_signal_failed', {
          projectId,
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })
  );
}
