// =============================================================================
// Notifications
// =============================================================================

export const NOTIFICATION_TYPES = [
  'task_complete',
  'needs_input',
  'error',
  'progress',
  'session_ended',
  'pr_created',
  'cron_failure',
  /** A project member @mentioned you in a session comment. */
  'mention',
  /** Someone commented on your session, or replied in a comment thread you are part of. */
  'comment',
  /** A session was shared with you, or your shared access to it was removed. */
  'session_access',
  /** An Operations-project agent asks a superadmin to approve an action. */
  'operations_approval',
  /** An agent asks for a secret value to be supplied through the in-chat card. */
  'secret_request',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NOTIFICATION_URGENCIES = ['high', 'medium', 'low'] as const;
export type NotificationUrgency = (typeof NOTIFICATION_URGENCIES)[number];

export const NOTIFICATION_CHANNELS = ['in_app', 'web_push'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export interface NotificationResponse {
  id: string;
  projectId: string | null;
  taskId: string | null;
  sessionId: string | null;
  type: NotificationType;
  urgency: NotificationUrgency;
  title: string;
  body: string | null;
  actionUrl: string | null;
  metadata: Record<string, unknown> | null;
  readAt: string | null;
  dismissedAt: string | null;
  createdAt: string;
}

export interface ListNotificationsResponse {
  notifications: NotificationResponse[];
  unreadCount: number;
  nextCursor: string | null;
}

export interface NotificationPreference {
  notificationType: NotificationType | '*';
  projectId: string | null;
  channel: NotificationChannel;
  enabled: boolean;
}

export interface NotificationPreferencesResponse {
  preferences: NotificationPreference[];
}

export interface UpdateNotificationPreferenceRequest {
  notificationType: NotificationType | '*';
  projectId?: string | null;
  channel: NotificationChannel;
  enabled: boolean;
}

export interface WebPushSubscriptionInput {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface WebPushSubscriptionResponse {
  endpoint: string;
  userAgent: string | null;
  disabledAt: string | null;
  failureCount: number;
  lastSuccessAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebPushSubscriptionsResponse {
  subscriptions: WebPushSubscriptionResponse[];
}

export interface CreateNotificationRequest {
  projectId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  type: NotificationType;
  urgency: NotificationUrgency;
  title: string;
  body?: string | null;
  actionUrl?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Where each notification type lives now that the inbox replaced the bell (spec idea
 * 01M7G03ZCQ6TM6CMEYDRKQ8ST9). `inbox`: the ask it announces is an inbox item, so the inbox
 * shows the item and the notification would be a duplicate. `update`: an FYI, listed under the
 * inbox's Updates chip. Exhaustive, so a new type must choose.
 */
export const NOTIFICATION_INBOX_ROLE: Record<NotificationType, 'inbox' | 'update'> = {
  needs_input: 'inbox',
  operations_approval: 'inbox',
  secret_request: 'inbox',
  task_complete: 'update',
  error: 'update',
  progress: 'update',
  session_ended: 'update',
  pr_created: 'update',
  cron_failure: 'update',
  mention: 'update',
  comment: 'update',
  session_access: 'update',
};

/** True for notifications the Updates chip lists (unknown types included, as neutral updates). */
export function isUpdateNotification(type: string): boolean {
  return (NOTIFICATION_INBOX_ROLE as Partial<Record<string, 'inbox' | 'update'>>)[type] !== 'inbox';
}

/**
 * Whether a notification announces (or accompanies) a change to an inbox item, so the person's
 * inbox must be read again: an `inbox`-role type, or any notification whose metadata names an
 * item (`inboxRef`, or `inboxItemRef` on task notices). A system error (`error`) or a task handed
 * to a person (`progress`) is an Updates notice that ALSO puts an item in the inbox.
 */
export function notificationTouchesInbox(
  type: string,
  metadata: Record<string, unknown> | null | undefined
): boolean {
  if (!isUpdateNotification(type)) return true;
  return typeof metadata?.inboxRef === 'string' || typeof metadata?.inboxItemRef === 'string';
}

/**
 * The notification socket's keepalive frames. The NotificationService Durable Object answers the
 * exact ping string with the pong string without waking (`setWebSocketAutoResponse`), so both
 * sides must send these strings byte for byte.
 */
export const NOTIFICATION_WS_PING = '{"type":"ping"}';
export const NOTIFICATION_WS_PONG = '{"type":"pong"}';

/** WebSocket message types for real-time notification delivery */
export type NotificationWsMessage =
  | { type: 'notification.new'; notification: NotificationResponse }
  | { type: 'notification.updated'; notification: NotificationResponse }
  | { type: 'notification.read'; notificationId: string }
  | { type: 'notification.dismissed'; notificationId: string }
  | { type: 'notification.all_read' }
  | { type: 'notification.unread_count'; count: number }
  /**
   * This person's inbox may have changed (an item filed, returned or closed): read the inbox
   * lists, counts and open item again. Carries no item data; the reads stay authoritative.
   */
  | { type: 'inbox.changed'; projectId: string | null }
  | { type: 'pong' };
