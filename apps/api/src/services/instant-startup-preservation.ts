/** Signed startup callbacks grant filesystem preservation, never disposal.
 * The persisted grant is tied to one agent and one live runtime incarnation.
 */
import { and, eq, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { ensureSessionSnapshotForSleep } from './session-snapshots';

interface StartupFailureIntent {
  version: 1;
  taskId: string;
  workspaceId: string;
  nodeId: string;
  userId: string;
  projectId: string;
  chatSessionId: string;
  agentSessionId: string;
  nodeRuntimeIncarnationId: string;
  workspaceGeneration: string;
}

function parseIntent(value: string | null | undefined): StartupFailureIntent | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    const row = maybeJsonRecord(parsed);
    if (!row) return null;
    if (row.version !== 1 || typeof row.workspaceGeneration !== 'string') return null;
    if (row.sleepRetry !== undefined) {
      const retry = maybeJsonRecord(row.sleepRetry);
      if (
        !retry ||
        typeof retry !== 'object' ||
        !['handoff_pending', 'node_lifecycle', 'handoff_quarantined'].includes(
          String(retry.owner)
        ) ||
        typeof retry.sleepClaimId !== 'string' ||
        !retry.sleepClaimId ||
        (retry.snapshotGeneration !== null && typeof retry.snapshotGeneration !== 'string')
      )
        return null;
    }
    const {
      taskId,
      workspaceId,
      nodeId,
      userId,
      projectId,
      chatSessionId,
      agentSessionId,
      nodeRuntimeIncarnationId,
    } = row;
    if (
      typeof taskId !== 'string' ||
      !taskId ||
      typeof workspaceId !== 'string' ||
      !workspaceId ||
      typeof nodeId !== 'string' ||
      !nodeId ||
      typeof userId !== 'string' ||
      !userId ||
      typeof projectId !== 'string' ||
      !projectId ||
      typeof chatSessionId !== 'string' ||
      !chatSessionId ||
      typeof agentSessionId !== 'string' ||
      !agentSessionId ||
      typeof nodeRuntimeIncarnationId !== 'string' ||
      !nodeRuntimeIncarnationId
    )
      return null;
    return {
      version: 1,
      taskId,
      workspaceId,
      nodeId,
      userId,
      projectId,
      chatSessionId,
      agentSessionId,
      nodeRuntimeIncarnationId,
      workspaceGeneration: row.workspaceGeneration,
    };
  } catch {
    return null;
  }
}

/** A durable grant cannot follow a rebind, a wake, or a replacement container. */
export async function loadInstantStartupFailureAgent(
  env: Env,
  snapshot: schema.SessionSnapshot | null | undefined,
  options: { allowSibling?: boolean; allowSleeping?: boolean } = {}
): Promise<{ id: string; agentType: string | null } | null> {
  const intent = parseIntent(snapshot?.startupFailureIntentJson);
  if (
    !snapshot ||
    !intent ||
    snapshot.runtime !== 'cf-container' ||
    (snapshot.sleepingAt && !options.allowSleeping) ||
    intent.workspaceId !== snapshot.workspaceId ||
    intent.nodeId !== snapshot.nodeId ||
    intent.userId !== snapshot.userId ||
    intent.projectId !== snapshot.projectId ||
    intent.chatSessionId !== snapshot.chatSessionId ||
    intent.agentSessionId !== snapshot.agentSessionId
  )
    return null;
  const db = drizzle(env.DATABASE, { schema });
  const row = await db
    .select({ id: schema.agentSessions.id, agentType: schema.agentSessions.agentType })
    .from(schema.agentSessions)
    .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.agentSessions.workspaceId))
    .innerJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
    .innerJoin(schema.tasks, eq(schema.tasks.id, intent.taskId))
    .where(
      and(
        eq(schema.agentSessions.id, intent.agentSessionId),
        eq(schema.agentSessions.userId, intent.userId),
        sql`${schema.agentSessions.status} IN ('running','error','recovery','sleeping')`,
        eq(schema.workspaces.id, intent.workspaceId),
        eq(schema.workspaces.nodeId, intent.nodeId),
        eq(schema.workspaces.userId, intent.userId),
        eq(schema.workspaces.projectId, intent.projectId),
        eq(schema.workspaces.chatSessionId, intent.chatSessionId),
        sql`COALESCE(${schema.workspaces.evictionGeneration}, '') = ${intent.workspaceGeneration}`,
        eq(schema.nodes.runtime, 'cf-container'),
        eq(schema.nodes.userId, intent.userId),
        sql`${schema.workspaces.status} IN ('running','recovery','sleeping','stopped')`,
        sql`${schema.nodes.status} IN ('running','recovery','sleeping')`,
        eq(schema.nodes.runtimeIncarnationId, intent.nodeRuntimeIncarnationId),
        eq(schema.tasks.status, 'failed'),
        eq(schema.tasks.workspaceId, intent.workspaceId),
        eq(schema.tasks.chatSessionId, intent.chatSessionId),
        eq(schema.tasks.projectId, intent.projectId)
      )
    )
    .get();
  if (!row) return null;
  // Whole-workspace sleep captures one harness. Another retained harness must
  // never be silently discarded just because the initial harness failed.
  if (
    !options.allowSibling &&
    (await db
      .select({ id: schema.agentSessions.id })
      .from(schema.agentSessions)
      .where(
        and(
          eq(schema.agentSessions.workspaceId, intent.workspaceId),
          ne(schema.agentSessions.id, intent.agentSessionId),
          notInArray(schema.agentSessions.status, ['stopped', 'completed'])
        )
      )
      .get())
  )
    return null;
  return row;
}

/** Retries may join only the original signed grant and its existing episode. */
async function joinExistingStartupPreservation(
  env: Env,
  existing: schema.SessionSnapshot | undefined,
  startupAgentSessionId: string
): Promise<boolean> {
  if (existing?.sleepingAt || existing?.sleepStatus === 'stopping') {
    if (
      existing.agentSessionId === startupAgentSessionId &&
      (await loadInstantStartupFailureAgent(env, existing, {
        allowSibling: true,
        allowSleeping: true,
      }))
    )
      return true;
    throw new Error('Startup preservation grant was superseded');
  }
  if (existing?.startupFailureIntentJson) {
    if (
      existing.agentSessionId === startupAgentSessionId &&
      (await loadInstantStartupFailureAgent(env, existing, { allowSibling: true }))
    ) {
      if (!existing.sleepStatus) throw new Error('Startup preservation episode was cancelled');
      return true;
    }
    throw new Error('Startup preservation grant was superseded');
  }
  return false;
}

export async function queueInstantStartupFailureSleep(
  env: Env,
  task: { id: string; projectId: string | null; chatSessionId: string | null },
  workspace: schema.Workspace,
  startupAgentSessionId?: string
): Promise<boolean> {
  if (!startupAgentSessionId) throw new Error('Startup callback agent identity is required');
  if (
    !workspace.nodeId ||
    !workspace.projectId ||
    !workspace.chatSessionId ||
    task.projectId !== workspace.projectId ||
    task.chatSessionId !== workspace.chatSessionId
  )
    return false;
  const db = drizzle(env.DATABASE, { schema });
  const node = await db
    .select()
    .from(schema.nodes)
    .where(eq(schema.nodes.id, workspace.nodeId))
    .get();
  if (
    node?.runtime !== 'cf-container' ||
    !node.runtimeIncarnationId ||
    node.userId !== workspace.userId
  )
    return false;
  const existing = await db
    .select()
    .from(schema.sessionSnapshots)
    .where(eq(schema.sessionSnapshots.chatSessionId, workspace.chatSessionId))
    .get();
  if (await joinExistingStartupPreservation(env, existing, startupAgentSessionId)) return true;
  const agent = await db
    .select()
    .from(schema.agentSessions)
    .where(
      and(
        eq(schema.agentSessions.id, startupAgentSessionId),
        eq(schema.agentSessions.workspaceId, workspace.id),
        eq(schema.agentSessions.userId, workspace.userId)
      )
    )
    .get();
  if (!agent || !['running', 'error', 'recovery'].includes(agent.status))
    throw new Error('Initial startup preservation agent is unavailable');
  const intent: StartupFailureIntent = {
    version: 1,
    taskId: task.id,
    workspaceId: workspace.id,
    nodeId: node.id,
    userId: workspace.userId,
    projectId: workspace.projectId,
    chatSessionId: workspace.chatSessionId,
    agentSessionId: agent.id,
    nodeRuntimeIncarnationId: node.runtimeIncarnationId,
    workspaceGeneration: workspace.evictionGeneration ?? '',
  };
  await ensureSessionSnapshotForSleep(db, env, {
    workspaceId: workspace.id,
    nodeId: node.id,
    userId: workspace.userId,
    projectId: workspace.projectId,
    chatSessionId: workspace.chatSessionId,
    agentSessionId: agent.id,
    runtime: 'cf-container',
  });
  // Mint once at the signed callback; retries never derive it from error text.
  const written = await db
    .update(schema.sessionSnapshots)
    .set({
      startupFailureIntentJson: JSON.stringify(intent),
      sleepStatus: 'scheduled',
      sleepAfter: new Date().toISOString(),
      sleepAttempts: 0,
      sleepEpisodeStartedAt: null,
      sleepEpisodeFailures: 0,
      sleepFallbackJson: null,
      sleepError: null,
      sleepClaimId: null,
      sleepClaimedAt: null,
      sleepStoppingSince: null,
    })
    .where(
      and(
        eq(schema.sessionSnapshots.chatSessionId, workspace.chatSessionId),
        eq(schema.sessionSnapshots.workspaceId, workspace.id),
        eq(schema.sessionSnapshots.nodeId, node.id),
        eq(schema.sessionSnapshots.agentSessionId, agent.id),
        isNull(schema.sessionSnapshots.sleepingAt),
        isNull(schema.sessionSnapshots.startupFailureIntentJson),
        sql`(${schema.sessionSnapshots.sleepStatus} IS NULL OR ${schema.sessionSnapshots.sleepStatus} IN ('scheduled', 'failed'))`,
        sql`EXISTS (SELECT 1 FROM workspaces w JOIN nodes n ON n.id=w.node_id
          WHERE w.id=${workspace.id} AND w.node_id=${node.id}
            AND w.chat_session_id=${workspace.chatSessionId} AND w.user_id=${workspace.userId}
            AND w.callback_generation IS ${workspace.callbackGeneration}
            AND COALESCE(w.eviction_generation,'')=${workspace.evictionGeneration ?? ''}
            AND w.status IN ('running','recovery') AND n.runtime='cf-container'
            AND n.runtime_incarnation_id=${node.runtimeIncarnationId} AND n.user_id=${workspace.userId})`
      )
    )
    .run();
  if (!written.meta.changes) {
    // Another signed callback may have won. Join its exact episode without
    // resetting attempts or resurrecting a grant cleared by a rebind/wake.
    const current = await db
      .select()
      .from(schema.sessionSnapshots)
      .where(eq(schema.sessionSnapshots.chatSessionId, workspace.chatSessionId))
      .get();
    if (
      !current ||
      current.agentSessionId !== agent.id ||
      !sameInstantStartupFailureIntentScope(
        current.startupFailureIntentJson,
        JSON.stringify(intent)
      ) ||
      !(await loadInstantStartupFailureAgent(env, current, {
        allowSibling: true,
        allowSleeping: true,
      }))
    )
      throw new Error('Startup preservation ownership changed');
  }
  return true;
}

/** Compare only the immutable grant; queue ownership can move pending -> owned. */
export function sameInstantStartupFailureIntentScope(
  leftJson: string | null | undefined,
  rightJson: string | null | undefined
): boolean {
  const left = parseIntent(leftJson);
  const right = parseIntent(rightJson);
  if (!left || !right) return false;
  return (
    [
      'version',
      'taskId',
      'workspaceId',
      'nodeId',
      'userId',
      'projectId',
      'chatSessionId',
      'agentSessionId',
      'nodeRuntimeIncarnationId',
      'workspaceGeneration',
    ] as const
  ).every((key) => left[key] === right[key]);
}
