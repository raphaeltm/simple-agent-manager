/** Load the retry source with both project and attributed-user authority. */
import { and, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../../db/schema';
const RETRYABLE_STATUSES = new Set(['failed', 'cancelled']);
export async function loadSamRetrySource(
  db: ReturnType<typeof drizzle<typeof schema>>,
  taskId: string,
  userId: string
) {
  if (!taskId) return { error: 'taskId is required.' };
  // Look up original task with ownership verification
  const rows = await db
    .select({
      id: schema.tasks.id,
      status: schema.tasks.status,
      description: schema.tasks.description,
      projectId: schema.tasks.projectId,
      missionId: schema.tasks.missionId,
      coordinationChannel: schema.tasks.coordinationChannel,
      taskMode: schema.tasks.taskMode,
      agentProfileHint: schema.tasks.agentProfileHint,
      agentConfigurationId: schema.tasks.agentConfigurationId,
      agentRunSettingsJson: schema.tasks.agentRunSettingsJson,
      skillId: schema.tasks.skillId,
      skillHint: schema.tasks.skillHint,
      resourceRequirementPlanJson: schema.tasks.resourceRequirementPlanJson,
      resourceRequirementsJson: schema.tasks.resourceRequirementsJson,
      resourceRequirementsSource: schema.tasks.resourceRequirementsSource,
      resolvedReservationJson: schema.tasks.resolvedReservationJson,
      requestedVmSize: schema.tasks.requestedVmSize,
      requestedVmSizeSource: schema.tasks.requestedVmSizeSource,
      userId: schema.tasks.userId,
      workspaceId: schema.tasks.workspaceId,
      credentialAttributionUserId: schema.tasks.credentialAttributionUserId,
      credentialAttributionProjectId: schema.tasks.credentialAttributionProjectId,
      credentialAttributionSource: schema.tasks.credentialAttributionSource,
      projectName: schema.projects.name,
      projectRepository: schema.projects.repository,
      projectInstallationId: schema.projects.installationId,
      projectDefaultBranch: schema.projects.defaultBranch,
      projectDefaultVmSize: schema.projects.defaultVmSize,
      projectResourceRequirementsJson: schema.projects.resourceRequirementsJson,
      projectDefaultWorkspaceProfile: schema.projects.defaultWorkspaceProfile,
      projectDefaultDevcontainerConfigName: schema.projects.defaultDevcontainerConfigName,
      projectDefaultAgentType: schema.projects.defaultAgentType,
      projectAgentDefaults: schema.projects.agentDefaults,
      projectTaskExecutionTimeoutMs: schema.projects.taskExecutionTimeoutMs,
      projectNodeCpuThresholdPercent: schema.projects.nodeCpuThresholdPercent,
      projectNodeMemoryThresholdPercent: schema.projects.nodeMemoryThresholdPercent,
      projectWarmNodeTimeoutMs: schema.projects.warmNodeTimeoutMs,
    })
    .from(schema.tasks)
    .innerJoin(schema.projects, eq(schema.tasks.projectId, schema.projects.id))
    .where(and(eq(schema.tasks.id, taskId), eq(schema.projects.userId, userId)))
    .limit(1);

  const original = rows[0];
  if (original?.userId !== userId) {
    return { error: 'Task not found or not owned by you.' };
  }

  if (!RETRYABLE_STATUSES.has(original.status)) {
    return {
      error: `Task is in '${original.status}' status — only failed or cancelled tasks can be retried.`,
    };
  }

  return original;
}
