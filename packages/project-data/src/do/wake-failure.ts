import {
  createModuleLogger,
  redactCredentialTokens,
  serializeError,
} from '@simple-agent-manager/worker-core';

import * as activity from './activity';
import { createAttentionMarker } from './attention';
import { persistSystemMessage } from './messages';
import { projectDataPorts } from './ports';
import type { Env } from './types';

const log = createModuleLogger('project_data.wake_failure');
export const WAKE_FAILED_ATTENTION_KIND = 'wake_failed';

type Broadcast = (type: string, payload: Record<string, unknown>, sessionId?: string) => void;

function announce(
  sessionId: string,
  content: string,
  persisted: NonNullable<ReturnType<typeof persistSystemMessage>>,
  broadcastEvent: Broadcast
): void {
  broadcastEvent(
    'message.new',
    {
      sessionId,
      messageId: persisted.id,
      role: 'system',
      content,
      toolMetadata: null,
      createdAt: persisted.now,
      sequence: persisted.sequence,
    },
    sessionId
  );
}

/**
 * A person's message expired in a chat that was not asleep, for example because its agent did not
 * come back after a VM agent restart. Without this line the message would just never be answered.
 */
export function showUndeliveredMessage(
  sql: SqlStorage,
  expired: {
    targetSessionId: string;
    deliveryId: string;
    lastError: string | null;
    maybeStarted: boolean;
  },
  broadcastEvent: Broadcast
): void {
  const { targetSessionId: sessionId, deliveryId } = expired;
  // The reason can quote what the VM answered or a transport error; it is shown in the chat.
  const lastError = expired.lastError
    ? redactCredentialTokens(expired.lastError, '[REDACTED]').replace(
        /(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi,
        '$1?[REDACTED]'
      )
    : null;
  const reason = lastError ? ` (${lastError})` : '';
  // A message the VM was being handed may already be running, and an answer arriving after the
  // expiry is refused (`prompt-delivery-results.ts`), so this line cannot be corrected later.
  const content = expired.maybeStarted
    ? `SAM could not confirm in time that your last message reached the agent${reason}. If the agent does not answer it, send it again.`
    : `Your last message did not reach the agent in time${reason}. Send it again.`;
  const persisted = persistSystemMessage(sql, sessionId, content);
  if (persisted) announce(sessionId, content, persisted, broadcastEvent);
  log.warn('prompt_delivery.undelivered_visible', {
    sessionId,
    deliveryId,
    lastError,
    maybeStarted: expired.maybeStarted,
  });
}

/**
 * A failed wake is one inbox error item in D1 `asks` (inbox slice E, dedupe key
 * `error:wake:<sessionId>`), not an attention marker: the chat list reads it back as its
 * `wake_failed` attention (`@simple-agent-manager/worker-core` `readOpenQuestionAttention`). A
 * repeat failure while the item is open updates it and posts nothing new in the chat.
 */
export interface RaiseSessionWakeFailureInput {
  sessionId: string;
  taskId?: string | null;
  deliveryId?: string | null;
  reason: string;
  detail?: string | null;
}

export async function raiseSessionWakeFailure(
  sql: SqlStorage,
  env: Env,
  projectId: string | null,
  input: RaiseSessionWakeFailureInput,
  broadcastEvent: Broadcast
): Promise<{ askId: string | null; messageId: string | null; inserted: boolean }> {
  const session = sql
    .exec(
      `SELECT id, task_id, workspace_id, created_by_user_id, topic, status
         FROM chat_sessions
        WHERE id = ?
        LIMIT 1`,
      input.sessionId
    )
    .toArray()[0];
  if (!session) return { askId: null, messageId: null, inserted: false };
  // An archived chat is a normal ending: nobody is waiting on it (policy a974b04f).
  if (session.status === 'archived') return { askId: null, messageId: null, inserted: false };

  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const taskId = input.taskId ?? text(session.task_id);
  const workspaceId = text(session.workspace_id);
  const detail = input.detail?.trim();
  const message =
    detail && detail !== input.reason ? `Wake failed: ${detail}` : `Wake failed: ${input.reason}`;

  let filed: { id: string; created: boolean } | null = null;
  if (projectId) {
    try {
      filed = await projectDataPorts().inboxErrors.fileWakeFailure(env, {
        projectId,
        sessionId: input.sessionId,
        createdByUserId: text(session.created_by_user_id),
        topic: text(session.topic),
      });
    } catch (error) {
      log.error('wake_failure.inbox_item_failed', {
        sessionId: input.sessionId,
        reason: input.reason,
        ...serializeError(error),
      });
    }
  }
  if (filed && !filed.created) {
    log.info('wake_failure.already_visible', {
      sessionId: input.sessionId,
      deliveryId: input.deliveryId ?? null,
      reason: input.reason,
      askId: filed.id,
    });
    return { askId: filed.id, messageId: null, inserted: false };
  }
  let markerId = filed?.id ?? null;
  if (!filed) {
    // One visible failure at a time, as before: an open marker already shows it.
    const existing = sql
      .exec(
        `SELECT id FROM session_attention_markers
          WHERE session_id = ? AND kind = ? AND resolved_at IS NULL LIMIT 1`,
        input.sessionId,
        WAKE_FAILED_ATTENTION_KIND
      )
      .toArray()[0];
    if (typeof existing?.id === 'string') {
      return { askId: null, messageId: null, inserted: false };
    }
    // The inbox item could not be filed (D1 unavailable, no one to address it to): fall back to
    // the chat's own marker so the failure never goes invisible. Readers still show it.
    try {
      markerId = createAttentionMarker(sql, {
        sessionId: input.sessionId,
        taskId,
        workspaceId,
        kind: WAKE_FAILED_ATTENTION_KIND,
        source: 'session_wake',
        reason: input.reason,
        metadata: JSON.stringify({ deliveryId: input.deliveryId ?? null, detail: detail ?? null }),
      }).id;
    } catch (error) {
      log.error('wake_failure.attention_marker_create_failed', {
        sessionId: input.sessionId,
        reason: input.reason,
        ...serializeError(error),
      });
    }
  }

  const persisted = persistSystemMessage(sql, input.sessionId, message);
  activity.recordActivityEventInternal(
    sql,
    'session.wake_failed',
    'system',
    null,
    workspaceId,
    input.sessionId,
    taskId,
    JSON.stringify({
      deliveryId: input.deliveryId ?? null,
      reason: input.reason,
      detail: detail ?? null,
      attentionMarkerId: markerId,
      messageId: persisted?.id ?? null,
    })
  );
  broadcastEvent(
    'session.wake_failed',
    {
      sessionId: input.sessionId,
      taskId,
      workspaceId,
      deliveryId: input.deliveryId ?? null,
      reason: input.reason,
      detail: detail ?? null,
      attentionMarkerId: markerId,
      messageId: persisted?.id ?? null,
    },
    input.sessionId
  );
  if (persisted) announce(input.sessionId, message, persisted, broadcastEvent);

  log.warn('wake_failure.visible', {
    sessionId: input.sessionId,
    taskId,
    workspaceId,
    deliveryId: input.deliveryId ?? null,
    reason: input.reason,
    detail: detail ?? null,
    attentionMarkerId: markerId,
    messageId: persisted?.id ?? null,
  });

  return { askId: markerId, messageId: persisted?.id ?? null, inserted: true };
}
