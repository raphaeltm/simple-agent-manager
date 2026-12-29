/**
 * SAM retry_subtask tool — retry a failed or cancelled task.
 *
 * Creates a new task with the same description and project, then starts
 * the task runner. The original task is left unchanged for history.
 */
import {
  createPersistedTaskResourcePlanJson,
  firstResourceRequirementLayerJson,
  mergeResourceRequirementLayers,
  readPersistedTaskResourcePlan,
  ResourceRequirementsValidationError,
} from '@simple-agent-manager/scheduler-core';
import { type TaskMode, type VMSize } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../../db/schema';
import type { Env } from '../../../env';
import { log } from '../../../lib/logger';
import { ulid } from '../../../lib/ulid';
import { AppError } from '../../../middleware/error';
import {
  samAssistantAttribution,
  withoutAuthorAttribution,
} from '../../../services/agent-authorship';
import { generateBranchName } from '../../../services/branch-name';
import {
  CAPACITY_PLACEMENT_SNAPSHOT_SQL_COLUMNS,
  CAPACITY_PLACEMENT_SNAPSHOT_SQL_PLACEHOLDERS,
  capacityPlacementSnapshotSqlValues,
} from '../../../services/capacity-placement-snapshot';
import { resolveSystemErrorFor } from '../../../services/inbox/system-error-resolve';
import { resolveTaskStartPlacementCredentialAttribution } from '../../../services/placement-resolver';
import { resolveProjectAgentDefault } from '../../../services/project-agent-defaults';
import * as projectDataService from '../../../services/project-data';
import {
  assertReplacementDeletionConfirmed,
  WorkspaceDeletionUnconfirmedError,
} from '../../../services/replacement-deletion-fence';
import { resolveSkillProfile } from '../../../services/skills';
import { markTaskFailedIfNonTerminal } from '../../../services/task-failure';
import { taskResourceLayers } from '../../../services/task-resource-layers';
import { startTaskRunnerDO } from '../../../services/task-runner-do';
import { generateTaskTitle, getTaskTitleConfig } from '../../../services/task-title';
import type { AnthropicToolDef, ToolContext } from '../types';

const RETRYABLE_STATUSES = ['failed', 'cancelled'];

export const retrySubtaskDef: AnthropicToolDef = {
  name: 'retry_subtask',
  description:
    'Retry a failed or cancelled task by creating a new task with the same description. ' +
    'Optionally provide a new description to adjust the instructions. ' +
    'The original task is preserved for history.',
  input_schema: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'The ID of the failed/cancelled task to retry.',
      },
      newDescription: {
        type: 'string',
        description: 'Optional new description. If omitted, reuses the original task description.',
      },
    },
    required: ['taskId'],
  },
};

async function replacementDeletionError(
  env: Env,
  sourceTaskId: string,
  projectId: string,
  userId: string
): Promise<{ error: string } | null> {
  try {
    await assertReplacementDeletionConfirmed(env, { sourceTaskId, projectId, userId });
    return null;
  } catch (error) {
    if (error instanceof WorkspaceDeletionUnconfirmedError) {
      return { error: error.message };
    }
    throw error;
  }
}

function readRetryPlan(
  original: Parameters<typeof readPersistedTaskResourcePlan>[0] & {
    projectResourceRequirementsJson: string | null;
  },
  profile: Parameters<typeof taskResourceLayers>[1]
) {
  try {
    const plan = readPersistedTaskResourcePlan(original);
    if (!plan.resolvedReservation) {
      plan.layers = mergeResourceRequirementLayers(
        taskResourceLayers(
          { resourceRequirementsJson: original.projectResourceRequirementsJson },
          profile
        ),
        plan.layers
      );
    }
    return plan;
  } catch (error) {
    if (error instanceof ResourceRequirementsValidationError || error instanceof AppError)
      return { error: error.message };
    throw error;
  }
}

export async function retrySubtask(
  input: { taskId: string; newDescription?: string },
  ctx: ToolContext
): Promise<unknown> {
  if (!input.taskId?.trim()) {
    return { error: 'taskId is required.' };
  }

  const env = ctx.env as unknown as Env;
  const db = drizzle(env.DATABASE, { schema });
  const taskId = input.taskId.trim();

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
      skillId: schema.tasks.skillId,
      skillHint: schema.tasks.skillHint,
      resourceRequirementPlanJson: schema.tasks.resourceRequirementPlanJson,
      resourceRequirementsJson: schema.tasks.resourceRequirementsJson,
      resourceRequirementsSource: schema.tasks.resourceRequirementsSource,
      resolvedReservationJson: schema.tasks.resolvedReservationJson,
      requestedVmSize: schema.tasks.requestedVmSize,
      requestedVmSizeSource: schema.tasks.requestedVmSizeSource,
      userId: schema.tasks.userId,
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
    .where(and(eq(schema.tasks.id, taskId), eq(schema.projects.userId, ctx.userId)))
    .limit(1);

  const original = rows[0];
  if (!original) {
    return { error: 'Task not found or not owned by you.' };
  }

  if (!RETRYABLE_STATUSES.includes(original.status)) {
    return {
      error: `Task is in '${original.status}' status — only failed or cancelled tasks can be retried.`,
    };
  }

  const deletionError = await replacementDeletionError(env, taskId, original.projectId, ctx.userId);
  if (deletionError) return deletionError;

  // Use new description or fall back to original, without the author line it already carries
  const description =
    input.newDescription?.trim() || withoutAuthorAttribution(original.description ?? '');
  if (!description) {
    return { error: 'Task has no description and no newDescription was provided.' };
  }
  // The replacement's first message is model-written, so it names the SAM assistant (constitution XV).
  const childDescription = description + samAssistantAttribution();

  // Resolve matching profiles before interpreting a persisted legacy agent-type
  // hint. Skill defaults/overrides retain their original layering semantics.
  const resolvedProfile =
    original.agentProfileHint || original.skillId
      ? await resolveSkillProfile(
          db,
          original.projectId,
          original.agentProfileHint,
          original.skillId,
          ctx.userId,
          env,
          { allowLegacyAgentTypeHint: Boolean(original.agentProfileHint) }
        )
      : null;
  const newTaskId = ulid();
  // Committed in the INSERT so the ProjectOrchestrator never sees this mission task unclaimed.
  const chatSessionId = crypto.randomUUID();
  // Match workspace MCP retries. A changed project or profile must not silently
  // switch the operating system of a task with a saved reservation.
  const plan = readRetryPlan({ ...original, taskId }, resolvedProfile);
  if ('error' in plan) return plan;

  const credentialAttributionUserId = original.credentialAttributionUserId ?? original.userId;
  const credentialAttributionSource = (original.credentialAttributionSource ??
    'user') as import('@simple-agent-manager/shared').CredentialSource;
  const credentialAttributionProjectId =
    credentialAttributionSource === 'project'
      ? (original.credentialAttributionProjectId ?? original.projectId)
      : null;

  const placementResolution = await resolveTaskStartPlacementCredentialAttribution(
    db,
    {
      entryPoint: 'retry-subtask',
      taskId: newTaskId,
      projectId: original.projectId,
      userId: ctx.userId,
      project: {
        id: original.projectId,
        defaultVmSize: original.projectDefaultVmSize,
        defaultWorkspaceProfile: original.projectDefaultWorkspaceProfile,
        defaultDevcontainerConfigName: original.projectDefaultDevcontainerConfigName,
        defaultAgentType: original.projectDefaultAgentType,
      },
      profile: resolvedProfile,
      explicit: {
        vmSize: plan.requestedVmSize,
        vmSizeSource: plan.requestedVmSizeSource ?? 'task',
        taskMode: (original.taskMode as TaskMode | null) ?? null,
      },
      inheritedCredentialAttribution: {
        userId: credentialAttributionUserId,
        projectId: credentialAttributionProjectId,
        source: credentialAttributionSource,
      },
      credentialProjectPolicy: 'inherited-or-none',
      taskModeDefault: 'workspace-profile',
      profileVmSizeSource: 'skill',
      resourceRequirements: plan.layers,
      resolvedReservationOverride: plan.resolvedReservation,
    },
    { env: ctx.env as unknown as Env }
  );
  if ('error' in placementResolution) {
    return placementResolution;
  }
  const {
    placement,
    effectiveProvider,
    credentialAttributionUserId: resolvedCredentialAttributionUserId,
    credentialAttributionProjectId: resolvedCredentialAttributionProjectId,
    credentialAttributionSource: resolvedCredentialAttributionSource,
    capacityPoolSelection,
    capacityPlacementSnapshot,
  } = placementResolution;
  const {
    vmSize: resolvedVmSize,
    vmSizeSource,
    vmLocation: resolvedVmLocation,
    workspaceProfile: resolvedWorkspaceProfile,
    devcontainerConfigName: resolvedDevcontainerConfigName,
    taskMode: resolvedTaskMode,
    agentType: resolvedAgentType,
    resolvedReservation,
  } = placement;

  // Generate new task
  const titleConfig = getTaskTitleConfig(env);
  const taskTitle = await generateTaskTitle(env, description, titleConfig);

  const branchPrefix = env.BRANCH_NAME_PREFIX || 'sam/';
  const branchMaxLength = parseInt(env.BRANCH_NAME_MAX_LENGTH || '60', 10);
  const branchName = generateBranchName(description, newTaskId, {
    prefix: branchPrefix,
    maxLength: branchMaxLength,
  });

  const now = new Date().toISOString();

  // Insert new task + status event (batched for atomicity)
  const [inserted] = await env.DATABASE.batch([
    env.DATABASE.prepare(
      // triggered_by 'mcp' like dispatch_task: the agent started this, not the person, so it
      // must not count as their own new chat (e.g. the new-chat profile picker's recents).
      `INSERT INTO tasks (id, project_id, user_id, chat_session_id, title, description,
       status, execution_step, priority, dispatch_depth, output_branch, created_by,
       task_mode, agent_profile_hint, skill_id, skill_hint, mission_id, coordination_channel, triggered_by,
       requested_vm_size, requested_vm_size_source, resource_requirements_json, resource_requirement_plan_json, resource_requirements_source, resolved_reservation_json,
       credential_attribution_user_id, credential_attribution_project_id, credential_attribution_source,
       ${CAPACITY_PLACEMENT_SNAPSHOT_SQL_COLUMNS},
       created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, 'queued', 'node_selection', 0, 0, ?, ?,
       ?, ?, ?, ?, ?, ?, 'mcp',
       ?, ?, ?, ?, ?, ?,
       ?, ?, ?,
       ${CAPACITY_PLACEMENT_SNAPSHOT_SQL_PLACEHOLDERS},
       ?, ?
       WHERE (? IS NULL OR EXISTS (
         SELECT 1 FROM missions WHERE id = ? AND project_id = ?
         AND status NOT IN ('cancelled', 'completed', 'failed')
       ))`
    ).bind(
      newTaskId,
      original.projectId,
      ctx.userId,
      chatSessionId,
      taskTitle,
      childDescription,
      branchName,
      ctx.userId,
      resolvedTaskMode,
      resolvedProfile?.profileId ?? original.agentProfileHint ?? null,
      resolvedProfile?.skillId ?? original.skillId ?? null,
      original.skillHint ?? original.skillId ?? null,
      original.missionId ?? null,
      original.coordinationChannel ?? null,
      resolvedVmSize,
      vmSizeSource,
      firstResourceRequirementLayerJson(plan.layers),
      createPersistedTaskResourcePlanJson({
        layers: plan.layers,
        resolvedReservation,
        requestedVmSize: resolvedVmSize,
        requestedVmSizeSource: vmSizeSource,
      }),
      resolvedReservation.source,
      JSON.stringify(resolvedReservation),
      resolvedCredentialAttributionUserId,
      resolvedCredentialAttributionProjectId,
      resolvedCredentialAttributionSource,
      ...capacityPlacementSnapshotSqlValues(capacityPlacementSnapshot),
      now,
      now,
      original.missionId ?? null,
      original.missionId ?? null,
      original.projectId
    ),
    env.DATABASE.prepare(
      `INSERT INTO task_status_events (id, task_id, from_status, to_status,
       actor_type, actor_id, reason, created_at)
       SELECT ?, ?, NULL, 'queued', 'user', ?, ?, ? WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)`
    ).bind(ulid(), newTaskId, ctx.userId, `Retry of task ${taskId} via SAM`, now, newTaskId),
  ]);

  if (!inserted?.meta.changes) return { error: 'Mission no longer accepts retried tasks' };

  // Create chat session
  let sessionId: string;
  try {
    sessionId = await projectDataService.createSession(
      env,
      original.projectId,
      null,
      taskTitle,
      newTaskId,
      ctx.userId,
      chatSessionId
    );
    await projectDataService.persistMessage(
      env,
      original.projectId,
      sessionId,
      'user',
      childDescription,
      null
    );
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await markTaskFailedIfNonTerminal(
      env.DATABASE,
      newTaskId,
      `Session creation failed: ${errorMsg}`,
      { env, projectId: original.projectId, source: 'sam.retry_subtask.session_creation' }
    );
    return {
      error: 'Failed to create chat session for the retried task. The error has been logged.',
    };
  }

  // Start TaskRunner DO
  const [userRow] = await db
    .select({ name: schema.users.name, email: schema.users.email, githubId: schema.users.githubId })
    .from(schema.users)
    .where(eq(schema.users.id, ctx.userId))
    .limit(1);

  const agentDefaults = resolveProjectAgentDefault(
    original.projectAgentDefaults as string | null,
    resolvedAgentType
  );

  try {
    await startTaskRunnerDO(env, {
      taskId: newTaskId,
      projectId: original.projectId,
      userId: ctx.userId,
      vmSize: resolvedVmSize,
      vmLocation: resolvedVmLocation,
      // Retried subtasks have their own output branch. Check that out from the
      // start so VM-agent completion pushes cannot land on the project default
      // branch.
      branch: branchName,
      defaultBranch: original.projectDefaultBranch,
      userName: userRow?.name ?? null,
      userEmail: userRow?.email ?? null,
      githubId: userRow?.githubId ?? null,
      taskTitle,
      taskDescription: childDescription,
      repository: original.projectRepository,
      installationId: original.projectInstallationId,
      outputBranch: branchName,
      projectDefaultVmSize: original.projectDefaultVmSize as VMSize | null,
      chatSessionId: sessionId,
      agentType: resolvedAgentType,
      workspaceProfile: resolvedWorkspaceProfile,
      devcontainerConfigName: resolvedDevcontainerConfigName,
      cloudProvider: placement.provider ?? effectiveProvider,
      explicitVmLocation: placement.explicitVmLocation === true,
      credentialAttributionUserId: resolvedCredentialAttributionUserId,
      credentialAttributionProjectId: resolvedCredentialAttributionProjectId,
      credentialAttributionSource: resolvedCredentialAttributionSource,
      taskMode: resolvedTaskMode,
      model: resolvedProfile?.model ?? agentDefaults.model,
      effort: resolvedProfile?.effort ?? null,
      permissionMode: resolvedProfile?.permissionMode ?? agentDefaults.permissionMode,
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: resolvedProfile?.systemPromptAppend ?? null,
      agentProfileHint: resolvedProfile?.profileId ?? original.agentProfileHint ?? null,
      projectScaling: {
        taskExecutionTimeoutMs: original.projectTaskExecutionTimeoutMs ?? null,
        nodeCpuThresholdPercent: original.projectNodeCpuThresholdPercent ?? null,
        nodeMemoryThresholdPercent: original.projectNodeMemoryThresholdPercent ?? null,
        warmNodeTimeoutMs: original.projectWarmNodeTimeoutMs ?? null,
      },
      resolvedReservation,
      capacityPoolSelection,
      vmSizeSource,
      retrySourceTaskId: taskId,
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await markTaskFailedIfNonTerminal(
      env.DATABASE,
      newTaskId,
      `Task runner startup failed: ${errorMsg}`,
      { env, projectId: original.projectId, source: 'sam.retry_subtask.runner_startup', sessionId }
    );
    return {
      error: 'Failed to start task runner for the retried task. The error has been logged.',
    };
  }

  const appDomain = `app.${env.BASE_DOMAIN}`;
  const taskUrl = `https://${appDomain}/projects/${original.projectId}/ideas/${newTaskId}`;

  // The retry worked: the original task's inbox error item closes (slice E). Never throws.
  await resolveSystemErrorFor(env, {
    projectId: original.projectId,
    source: 'task',
    subjectId: taskId,
    resolution: 'retried',
    resolvedByUserId: ctx.userId,
  });

  log.info('sam.retry_subtask.created', {
    originalTaskId: taskId,
    newTaskId,
    projectId: original.projectId,
  });

  return {
    newTaskId,
    originalTaskId: taskId,
    sessionId,
    branchName,
    title: taskTitle,
    status: 'queued',
    url: taskUrl,
    message: `Retry task created. Track progress at: ${taskUrl}`,
  };
}
