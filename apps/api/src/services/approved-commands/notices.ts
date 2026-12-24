import * as v from 'valibot';

import { resolveDurableExecutionConfig } from '../../durable-objects/project-data/durable-execution-config';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { acceptPromptDelivery } from '../project-data';
import { membership } from './identity';

const noticeSchema = v.object({
  id: v.string(),
  project_id: v.string(),
  session_id: v.string(),
  task_id: v.string(),
  user_id: v.string(),
  message: v.string(),
  version: v.string(),
});
/** Durable source records are the outbox. Retries reuse one delivery id and never start work. */
export async function notifyCommand(env: Env, kind: 'revision' | 'run', id: string): Promise<void> {
  const table = kind === 'revision' ? 'approved_command_revisions' : 'approved_command_runs';
  const row = await env.DATABASE.prepare(
    kind === 'revision'
      ? `SELECT id, project_id, session_id, task_id, proposer_user_id AS user_id, decision_id AS version, 'Command revision ' || status || '. Read approved_commands_read list before requesting a command.' AS message FROM ${table} WHERE id = ? AND status IN ('approved','declined','revoked') AND notified_at IS NULL`
      : `SELECT id, project_id, session_id, task_id, user_id, result_id AS version, 'Approved command ' || name || ': ' || status || '. ' || message || '. No following command was started.' AS message FROM ${table} WHERE id = ? AND released = 1 AND notified_at IS NULL`
  )
    .bind(id)
    .first();
  if (!row) return;
  const p = v.safeParse(noticeSchema, row);
  if (!p.success) {
    log.warn('approved_commands.notice_invalid', { id, kind });
    return;
  }
  const n = p.output;
  const config = resolveDurableExecutionConfig(env);
  if (!config.deliveryEnabled) return;
  try {
    await membership(env, n.project_id, n.user_id);
    await acceptPromptDelivery(env, n.project_id, {
      deliveryId: `approved-command:${kind}:${n.id}:${n.version}`,
      targetSessionId: n.session_id,
      sourceTaskId: n.task_id || undefined,
      displayContent: n.message,
      deliveryContent: n.message,
      senderType: 'system',
      senderId: null,
      messageClass: 'deliver',
      sourceKind: 'inbox_ask',
      ttlMs: config.ttlMs,
      metadata: { creatorUserId: n.user_id },
    });
    await env.DATABASE.prepare(
      `UPDATE ${table} SET notified_at = ? WHERE id = ? AND notified_at IS NULL AND ${kind === 'revision' ? 'decision_id' : 'result_id'} = ?`
    )
      .bind(Date.now(), id, n.version)
      .run();
  } catch {
    log.warn('approved_commands.notice_retry_pending', { id, kind });
  }
}
