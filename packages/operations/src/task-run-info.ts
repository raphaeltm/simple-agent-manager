/** Safe run attribution for task reads. Credential references stay inside SQL. */
import { maybeJsonRecord } from '@simple-agent-manager/worker-core';
import * as schema from '@simple-agent-manager/worker-core/schema';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

type Db = ReturnType<typeof drizzle<typeof schema>>;
function record(raw: string | null) {
  if (!raw) return null;
  try {
    return maybeJsonRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}
const text = (value: unknown) => (typeof value === 'string' ? value : null);

export async function taskRunInfo(
  db: Db,
  input: {
    taskId: string;
    projectId: string;
    ownerId: string;
    callerId: string;
    workspaceId: string | null;
    configurationId: string | null;
    settingsJson: string | null;
  }
) {
  const resolved = record(input.settingsJson);
  // Account names belong only to the launching person; other project members may
  // read task progress without gaining that person's account inventory.
  const own = input.ownerId === input.callerId;
  const primaryAgentCondition =
    typeof resolved?.agentType === 'string'
      ? eq(schema.agentSessions.agentType, resolved.agentType)
      : undefined;
  const [sessions, configurations] = await Promise.all([
    input.workspaceId
      ? db
          .select({
            runtimeContractJson: schema.agentSessions.runtimeContractJson,
            accountName: own ? schema.ccCredentials.name : sql<null>`NULL`,
            credentialScope: schema.agentSessions.agentCredentialScope,
            credentialRecorded: sql<boolean>`${schema.agentSessions.agentCredentialGeneration} > 0`,
          })
          .from(schema.agentSessions)
          .innerJoin(
            schema.workspaces,
            and(
              eq(schema.workspaces.id, schema.agentSessions.workspaceId),
              eq(schema.workspaces.projectId, input.projectId),
              eq(schema.workspaces.userId, input.ownerId)
            )
          )
          .leftJoin(
            schema.ccCredentials,
            and(
              eq(schema.ccCredentials.ownerId, input.ownerId),
              sql`${schema.agentSessions.agentCredentialReference} = 'cc_credentials:' || ${schema.ccCredentials.id}`
            )
          )
          .where(
            and(
              eq(schema.agentSessions.workspaceId, input.workspaceId),
              eq(schema.agentSessions.userId, input.ownerId),
              // A workspace may hold newer secondary agents or an older task.
              // Only this task's primary runtime is evidence of what it started.
              sql`CASE WHEN json_valid(${schema.agentSessions.runtimeContractJson}) THEN
                json_extract(${schema.agentSessions.runtimeContractJson}, '$.taskContext.taskId') = ${input.taskId}
                AND json_extract(${schema.agentSessions.runtimeContractJson}, '$.taskContext.projectId') = ${input.projectId}
                ELSE 0 END`,
              primaryAgentCondition
            )
          )
          .orderBy(desc(schema.agentSessions.updatedAt), desc(schema.agentSessions.id))
          .limit(1)
      : [],
    own && input.configurationId
      ? db
          .select({ name: schema.ccConfigurations.name })
          .from(schema.ccConfigurations)
          .where(
            and(
              eq(schema.ccConfigurations.id, input.configurationId),
              eq(schema.ccConfigurations.ownerId, input.ownerId)
            )
          )
          .limit(1)
      : [],
  ]);
  const session = sessions[0];
  const runtime = record(session?.runtimeContractJson ?? null);
  return {
    resolved: resolved
      ? {
          agentType: text(resolved.agentType),
          model: text(resolved.model),
          effort: text(resolved.effort),
        }
      : null,
    overriddenFields: Array.isArray(resolved?.overriddenFields)
      ? resolved.overriddenFields.filter((field): field is string => typeof field === 'string')
      : [],
    requestedAccountName: configurations[0]?.name ?? null,
    started: runtime
      ? {
          agentType: text(runtime.agentType),
          model: text(runtime.model),
          effort: text(runtime.effort),
        }
      : null,
    seededAccountName: session?.accountName ?? null,
    credentialScope: session?.credentialScope ?? null,
    bootRecorded: Boolean(session?.credentialRecorded),
  };
}
