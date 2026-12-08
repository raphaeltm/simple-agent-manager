import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { NodeAgentHttpError } from './node-agent';
import type { SleepWorkspace } from './session-sleep-workspace';

/** A superseded attempt must end, rather than retry against its successor. */
export class SessionSleepRuntimeChangedError extends Error {
  constructor() {
    super('Workspace sleep runtime identity changed; the replacement runtime was left alone');
    this.name = 'SessionSleepRuntimeChangedError';
  }
}

export function sessionSleepRuntimeChanged(error: unknown): boolean {
  if (error instanceof SessionSleepRuntimeChangedError) return true;
  if (!(error instanceof NodeAgentHttpError) || error.statusCode !== 409) return false;
  try {
    const body: unknown = JSON.parse(error.responseBody);
    if (!body || typeof body !== 'object') return false;
    return (
      ('message' in body && body.message === 'workspace eviction generation changed') ||
      ('error' in body && body.error === 'workspace eviction generation changed')
    );
  } catch {
    return false;
  }
}

export function sleepRuntimeIdentity(workspace: SleepWorkspace) {
  return and(
    eq(schema.workspaces.id, workspace.id),
    eq(schema.workspaces.userId, workspace.userId),
    eq(schema.workspaces.projectId, workspace.projectId),
    eq(schema.workspaces.nodeId, workspace.nodeId),
    eq(schema.workspaces.chatSessionId, workspace.chatSessionId),
    ...(workspace.nodeRuntime === 'cf-container'
      ? [
          sql`EXISTS (SELECT 1 FROM nodes sleep_node
          WHERE sleep_node.id = ${workspace.nodeId} AND sleep_node.user_id = ${workspace.userId}
            AND sleep_node.runtime = 'cf-container'
            AND sleep_node.runtime_incarnation_id IS ${workspace.nodeRuntimeIncarnationId ?? null})`,
        ]
      : []),
    workspace.evictionGeneration == null
      ? isNull(schema.workspaces.evictionGeneration)
      : eq(schema.workspaces.evictionGeneration, workspace.evictionGeneration)
  );
}

export async function assertSleepRuntimeIdentity(
  env: Env,
  workspace: SleepWorkspace
): Promise<void> {
  const current = await drizzle(env.DATABASE, { schema })
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)
    .where(
      and(
        sleepRuntimeIdentity(workspace),
        inArray(schema.workspaces.status, ['running', 'recovery', 'sleeping', 'stopped'])
      )
    )
    .get();
  if (!current) throw new SessionSleepRuntimeChangedError();
}

/** All final status mirrors must lose together if the captured claim was replaced. */
export function sleepFinalizationClaim(
  workspace: SleepWorkspace,
  claimId: string,
  snapshot: schema.SessionSnapshot | null
) {
  return sql`EXISTS (SELECT 1 FROM session_snapshots sleep_owner
    WHERE sleep_owner.chat_session_id = ${workspace.chatSessionId}
      AND sleep_owner.workspace_id = ${workspace.id} AND sleep_owner.node_id = ${workspace.nodeId}
      AND sleep_owner.project_id = ${workspace.projectId} AND sleep_owner.user_id = ${workspace.userId}
      AND sleep_owner.agent_session_id IS ${snapshot?.agentSessionId ?? null}
      AND sleep_owner.sleep_status = 'stopping' AND sleep_owner.sleep_claim_id = ${claimId}
      AND sleep_owner.snapshot_generation IS ${snapshot?.snapshotGeneration ?? null}
      AND sleep_owner.startup_failure_intent_json IS ${snapshot?.startupFailureIntentJson ?? null})`;
}
