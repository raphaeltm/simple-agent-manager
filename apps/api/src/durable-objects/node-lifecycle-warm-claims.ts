/**
 * Warm-node claim bookkeeping on D1 `tasks`, used by NodeLifecycle's serialized
 * claim/release transitions. One conditional write both proves live recovery
 * authority and records the exact node claim.
 */
import { TASK_TERMINAL_STATUSES } from '@simple-agent-manager/shared';

import { log } from '../lib/logger';
import {
  isSessionRecoveryTaskAuthorized,
  type SessionRecoverySourceTaskGuard,
  sourceProjectMemberAuthoritySql,
} from '../services/session-recovery-authority';
import type { NodeLifecycleEnv, WarmNodeClaimRefusalReason } from './node-lifecycle-types';

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(TASK_TERMINAL_STATUSES);
const TERMINAL_TASK_STATUSES_SQL = TASK_TERMINAL_STATUSES.map((status) => `'${status}'`).join(', ');

export async function persistWarmNodeClaim(
  env: NodeLifecycleEnv,
  nodeId: string,
  taskId: string,
  sourceTaskGuard?: SessionRecoverySourceTaskGuard
): Promise<'claimed' | 'unavailable' | 'source_task_revoked'> {
  const now = new Date().toISOString();
  const guarded = sourceTaskGuard ? 1 : 0;
  const result = await env.DATABASE.prepare(
    `UPDATE tasks AS recovery
        SET claimed_warm_node_at = CASE
              WHEN recovery.claimed_warm_node_id = ?
               AND recovery.claimed_warm_node_at IS NOT NULL
                THEN recovery.claimed_warm_node_at
              ELSE ?
            END,
            claimed_warm_node_id = ?, updated_at = ?
      WHERE recovery.id = ?
        AND recovery.status NOT IN ('completed', 'failed', 'cancelled')
        AND EXISTS (SELECT 1 FROM nodes WHERE id = ? AND status = 'running')
        -- No age bound: a stalled non-terminal claimant blocks the node
        -- (tasks/backlog/2026-12-28-warm-claim-incumbent-unbounded.md).
        AND NOT EXISTS (
          SELECT 1 FROM tasks incumbent
           WHERE incumbent.claimed_warm_node_id = ?
             AND incumbent.id != recovery.id
             AND incumbent.status NOT IN ('completed', 'failed', 'cancelled')
        )
        AND (
          ? = 0
          OR (
            recovery.recovery_source_task_id = ?
            AND recovery.project_id = ?
            AND recovery.chat_session_id = ?
            AND recovery.triggered_by = 'session-recovery'
            AND EXISTS (
              SELECT 1 FROM tasks source
               WHERE source.id = ?
                 AND source.project_id = recovery.project_id
                 ${sourceTaskGuard?.projectEventWake ? sourceProjectMemberAuthoritySql() : ''}
                 ${
                   sourceTaskGuard?.requiredProjectMemberId
                     ? `AND EXISTS (
                   SELECT 1 FROM project_members scheduled_member
                     JOIN users scheduled_user ON scheduled_user.id = scheduled_member.user_id
                   WHERE scheduled_member.project_id = recovery.project_id
                     AND scheduled_member.user_id = ?
                     AND scheduled_member.status = 'active' AND scheduled_user.status = 'active'
                     AND scheduled_member.role IN ('owner','admin','maintainer')
                 )`
                     : ''
                 }
                 AND (
                   source.status NOT IN ('completed', 'failed', 'cancelled')
                   OR (
                     source.status = 'cancelled'
                     AND source.superseded_by_task_id = recovery.id
                   )
                 )
            )
            AND EXISTS (
              SELECT 1 FROM session_snapshots snapshot
               WHERE snapshot.chat_session_id = recovery.chat_session_id
                 AND snapshot.project_id = recovery.project_id
                 AND snapshot.recovery_task_id = recovery.id
                 AND snapshot.recovery_status IN ('waking', 'restored')
            )
          )
        )`
  )
    .bind(
      nodeId,
      now,
      nodeId,
      now,
      taskId,
      nodeId,
      nodeId,
      guarded,
      sourceTaskGuard?.taskId ?? '',
      sourceTaskGuard?.projectId ?? '',
      sourceTaskGuard?.chatSessionId ?? '',
      sourceTaskGuard?.taskId ?? '',
      ...(sourceTaskGuard?.requiredProjectMemberId ? [sourceTaskGuard.requiredProjectMemberId] : [])
    )
    .run();
  if ((result.meta.changes ?? 0) > 0) return 'claimed';
  if (!sourceTaskGuard) return 'unavailable';
  const authorized = await isSessionRecoveryTaskAuthorized(env.DATABASE, {
    recoveryTaskId: taskId,
    sourceTaskId: sourceTaskGuard.taskId,
    projectId: sourceTaskGuard.projectId,
    chatSessionId: sourceTaskGuard.chatSessionId,
    projectEventWake: sourceTaskGuard.projectEventWake,
    requiredProjectMemberId: sourceTaskGuard.requiredProjectMemberId,
  });
  return authorized ? 'unavailable' : 'source_task_revoked';
}

export async function clearWarmNodeClaim(
  env: NodeLifecycleEnv,
  taskId: string,
  nodeId: string
): Promise<void> {
  await env.DATABASE.prepare(
    `UPDATE tasks
        SET claimed_warm_node_id = NULL, claimed_warm_node_at = NULL, updated_at = ?
      WHERE id = ? AND claimed_warm_node_id = ?`
  )
    .bind(new Date().toISOString(), taskId, nodeId)
    .run();
}

export interface WarmNodeClaimRefusal {
  reason: WarmNodeClaimRefusalReason;
  detail: Record<string, string | null>;
}

/**
 * Name which predicate of `persistWarmNodeClaim` refused the write. Runs only after a refusal,
 * so a successful claim pays nothing. The read happens after the write, so it describes the
 * state a moment later: it is a diagnosis, never an authorization input.
 */
export async function explainWarmNodeClaimRefusal(
  env: NodeLifecycleEnv,
  nodeId: string,
  taskId: string,
  guarded: boolean
): Promise<WarmNodeClaimRefusal> {
  try {
    const row = await env.DATABASE.prepare(
      `SELECT
         (SELECT status FROM tasks WHERE id = ?) AS task_status,
         (SELECT status FROM nodes WHERE id = ?) AS node_status,
         (SELECT incumbent.id FROM tasks incumbent
           WHERE incumbent.claimed_warm_node_id = ? AND incumbent.id != ?
             AND incumbent.status NOT IN (${TERMINAL_TASK_STATUSES_SQL})
           LIMIT 1) AS incumbent_task_id`
    )
      .bind(taskId, nodeId, nodeId, taskId)
      .first<{
        task_status: string | null;
        node_status: string | null;
        incumbent_task_id: string | null;
      }>();
    const detail = {
      taskStatus: row?.task_status ?? null,
      nodeStatus: row?.node_status ?? null,
      incumbentTaskId: row?.incumbent_task_id ?? null,
    };
    if (!detail.taskStatus) return { reason: 'task_missing', detail };
    if (TERMINAL_TASK_STATUSES.has(detail.taskStatus)) return { reason: 'task_terminal', detail };
    if (detail.nodeStatus !== 'running') return { reason: 'node_not_running', detail };
    if (detail.incumbentTaskId) return { reason: 'incumbent_claim', detail };
    if (guarded) return { reason: 'recovery_guard_unmet', detail };
    return { reason: 'claim_write_refused', detail };
  } catch (error) {
    log.warn('node_lifecycle.claim_refusal_lookup_failed', {
      nodeId,
      taskId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { reason: 'claim_write_refused', detail: { lookupError: String(error) } };
  }
}
