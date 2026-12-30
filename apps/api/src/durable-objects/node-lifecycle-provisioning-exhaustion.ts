/** Bounded terminal reporting for durable node provisioning; called outside the alarm mutex. */
import type { Env } from '../env';
import { notifyFailedSweeps } from '../scheduled/failed-sweep-notifications';
import { releaseDurableTunnelBeforeVm } from '../services/node-provisioning-predicates';
import { persistError } from '../services/observability';
import { taskStatusIsNonTerminalSql, TERMINAL_STATUS_VALUES } from '../services/task-status';
import type { DirectProvisioningIntent } from './node-lifecycle-provisioning-types';

export async function reportProvisioningExhausted(
  env: Env,
  intent: DirectProvisioningIntent
): Promise<void> {
  const failureMessage = `Durable provisioning exhausted (${intent.incarnationId}): ${intent.lastError}`;
  await env.DATABASE.prepare(
    `UPDATE nodes SET error_message=?,updated_at=?
        WHERE id=? AND user_id=? AND runtime_incarnation_id=? AND runtime_termination_confirmed_at IS NULL
          AND provider_instance_id IS NULL AND status NOT IN ('deleted','stopped')`
  )
    .bind(
      'Allocation unresolved; operator recovery required: ' + intent.lastError,
      new Date().toISOString(),
      intent.input.nodeId,
      intent.input.userId,
      intent.incarnationId
    )
    .run();
  const workspace = intent.input.workspace;
  if (workspace) {
    const changed = await env.DATABASE.prepare(
      `UPDATE workspaces SET status='error',error_message=?,updated_at=?
          WHERE id=? AND user_id=? AND project_id=? AND chat_session_id IS ?
          AND (node_id=? OR (?=1 AND node_id IS NULL))
          AND (status='creating' OR (status='error' AND error_message=?)) AND runtime_deletion_confirmed_at IS NULL
          AND EXISTS (SELECT 1 FROM nodes n WHERE n.id=? AND n.user_id=?
            AND n.runtime_incarnation_id IN (?,?))`
    )
      .bind(
        failureMessage,
        new Date().toISOString(),
        workspace.placement.id,
        intent.input.userId,
        workspace.placement.projectId,
        workspace.chatSessionId,
        intent.input.nodeId,
        workspace.mustProvisionNode ? 1 : 0,
        failureMessage,
        intent.input.nodeId,
        intent.input.userId,
        intent.initialIncarnationId,
        intent.incarnationId
      )
      .run();
    if ((changed.meta.changes ?? 0) === 1) {
      // Replays may resume after the workspace write. Only this intent's still-current
      // failure may close metering or fail its task; a concurrent callback/owner change wins.
      const failureScope = `SELECT 1 FROM workspaces w JOIN nodes n ON n.id=?
            WHERE w.id=? AND w.user_id=? AND w.project_id=? AND w.chat_session_id IS ?
            AND (w.node_id=? OR (?=1 AND w.node_id IS NULL)) AND w.status='error'
            AND w.error_message=? AND w.runtime_deletion_confirmed_at IS NULL
            AND n.user_id=w.user_id AND n.runtime_incarnation_id IN (?,?)`;
      const scopeBindings = [
        intent.input.nodeId,
        workspace.placement.id,
        intent.input.userId,
        workspace.placement.projectId,
        workspace.chatSessionId,
        intent.input.nodeId,
        workspace.mustProvisionNode ? 1 : 0,
        failureMessage,
        intent.initialIncarnationId,
        intent.incarnationId,
      ];
      await env.DATABASE.prepare(
        `UPDATE compute_usage SET ended_at=?
            WHERE workspace_id=? AND ended_at IS NULL AND EXISTS (${failureScope})`
      )
        .bind(new Date().toISOString(), workspace.placement.id, ...scopeBindings)
        .run();
      await env.DATABASE.prepare(
        `UPDATE tasks SET status='failed',error_message=?,updated_at=?
            WHERE id=? AND workspace_id=? AND user_id=? AND ${taskStatusIsNonTerminalSql()}
              AND EXISTS (${failureScope})`
      )
        .bind(
          failureMessage,
          new Date().toISOString(),
          workspace.taskId,
          workspace.placement.id,
          intent.input.userId,
          ...TERMINAL_STATUS_VALUES,
          ...scopeBindings
        )
        .run();
    }
  }
  await releaseDurableTunnelBeforeVm(env, intent);
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: 'error',
      message: 'Durable provisioning requires operator recovery: ' + intent.lastError,
      nodeId: intent.input.nodeId,
      userId: intent.input.userId,
      context: {
        component: 'node-provisioning',
        nodeId: intent.input.nodeId,
        attempts: intent.attempts,
        runtimeIncarnationId: intent.incarnationId,
        resourceState: 'unknown',
      },
    },
    env
  );
  await notifyFailedSweeps(env, ['node-provisioning-unresolved']);
}
