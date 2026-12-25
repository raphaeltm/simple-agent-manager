/**
 * Notification preferences in the per-user NotificationService Durable Object's SQLite
 * (`notification_preferences`). Resolution order: a project-specific row, then the type's global
 * row, then the global wildcard (`*`); with none, a notification is enabled.
 */
import type { NotificationChannel, NotificationType } from '@simple-agent-manager/shared';

import {
  parseNotificationPreferenceRow,
  toStoredPreferenceProjectId,
} from './notification-row-schemas';
import { parseEnabled } from './project-data/row-schemas';

export interface NotificationPreferenceRow {
  notificationType: string;
  projectId: string | null;
  channel: string;
  enabled: boolean;
}

export function readNotificationPreferences(
  sql: SqlStorage,
  userId: string
): NotificationPreferenceRow[] {
  return sql
    .exec(`SELECT * FROM notification_preferences WHERE user_id = ?`, userId)
    .toArray()
    .map((row) => parseNotificationPreferenceRow(row));
}

export function writeNotificationPreference(
  sql: SqlStorage,
  userId: string,
  notificationType: string,
  channel: string,
  enabled: boolean,
  projectId?: string | null
): void {
  sql.exec(
    `INSERT INTO notification_preferences (user_id, notification_type, project_id, channel, enabled)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, notification_type, project_id, channel)
     DO UPDATE SET enabled = excluded.enabled`,
    userId,
    notificationType,
    toStoredPreferenceProjectId(projectId),
    channel,
    enabled ? 1 : 0
  );
}

export function resolveNotificationEnabled(
  sql: SqlStorage,
  userId: string,
  notificationType: NotificationType,
  projectId: string | null | undefined,
  channel: NotificationChannel
): boolean {
  const storedProjectId = toStoredPreferenceProjectId(projectId);
  const globalScope = toStoredPreferenceProjectId(null);
  const lookup = (type: string, scope: string, context: string): boolean | null => {
    const rows = sql
      .exec(
        `SELECT enabled FROM notification_preferences
         WHERE user_id = ? AND notification_type = ? AND project_id = ? AND channel = ?`,
        userId,
        type,
        scope,
        channel
      )
      .toArray();
    return rows.length > 0 ? parseEnabled(rows[0], context) : null;
  };
  // Project-specific first (only for a real, non-global scope), then the type's global
  // preference, then the global wildcard. Default: enabled.
  return (
    (storedProjectId !== globalScope
      ? lookup(notificationType, storedProjectId, 'notification.pref_project')
      : null) ??
    lookup(notificationType, globalScope, 'notification.pref_type') ??
    lookup('*', globalScope, 'notification.pref_global') ??
    true
  );
}
