/** Dispatch a project task using explicit → profile → project → platform configuration. */
import {
  collectStoredResourceRequirementLayers,
  createPersistedTaskResourcePlanJson,
  firstResourceRequirementLayer,
  firstResourceRequirementLayerJson,
  mergeResourceRequirementLayers,
  ResourceRequirementsValidationError,
} from '@simple-agent-manager/scheduler-core';
import type {
  CapacityPlacementSnapshot,
  CredentialProvider,
  CredentialSource,
} from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { ulid } from '../../lib/ulid';
import { AppError } from '../../middleware/error';
import { generateBranchName } from '../../services/branch-name';
import { capacityPlacementSnapshotSqlValues } from '../../services/capacity-placement-snapshot';
import {
  PlacementResolutionError,
  resolveTaskStartPlacement,
  resolveTaskStartPlacementCredentialAttributionFromPlacement,
  type TaskStartCapacityPoolSelection,
  type TaskStartPlacement,
  type TaskStartPlacementInput,
} from '../../services/placement-resolver';
import { resolveProjectAgentDefault } from '../../services/project-agent-defaults';
import { validateRunAgentConfiguration } from '../../services/run-agent-configuration';
import { resolveSkillProfile } from '../../services/skills';
import {
  type DispatchRunSettings,
  reportTaskRunRefusal,
  resolveDispatchRunSettings,
} from '../../services/task-run-settings';
import { startTaskRunnerDO } from '../../services/task-runner-do';
import { resolveWorkspaceRuntime } from '../../services/workspace-runtime';
import {
  ACTIVE_STATUSES,
  getMcpLimits,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  type McpTokenData,
} from './_helpers';
import {
  recomputeDispatchMissionSchedulerState,
  recordDispatchActivityEvent,
} from './dispatch-activity';
import { checkDispatchAdmission } from './dispatch-admission';
import { buildDispatchDescription } from './dispatch-description';
import { type DispatchExecutionContext, getRuntimeValidationError } from './dispatch-instant';
import { launchDispatchRuntime } from './dispatch-runtime-launch';
import { buildDispatchTaskSuccessResponse } from './dispatch-task-response';
import { insertDispatchedTask } from './dispatch-task-storage';
import { parseDispatchTaskParams } from './dispatch-tool-params';
import { requireMcpTaskWriteProject } from './task-project-access';

export { getConversationTaskModeWarning } from './dispatch-task-response';

export async function handleDispatchTask(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env,
  execCtx?: DispatchExecutionContext
): Promise<JsonRpcResponse> {
  const limits = getMcpLimits(env);
  const db = drizzle(env.DATABASE, { schema });

  const parsedParams = parseDispatchTaskParams(requestId, params, limits, env);
  if ('error' in parsedParams) {
    reportTaskRunRefusal({
      surface: 'mcp.dispatch_params',
      userId: tokenData.userId,
      projectId: tokenData.projectId,
      taskId: tokenData.taskId,
    });
    return parsedParams.error;
  }
  const {
    runOverrides,
    description,
    vmSize,
    explicitRuntime,
    priority,
    references,
    explicitBranch,
    agentProfileId,
    skillId,
    explicitTaskMode,
    explicitAgentType,
    explicitWorkspaceProfile,
    explicitDevcontainerConfigName,
    explicitProvider,
    explicitVmLocation,
    explicitMissionId,
    resourceRequirements,
    explicitCoordinationChannel,
  } = parsedParams.parsed;

  const projectOrError = await requireMcpTaskWriteProject(
    db,
    tokenData.projectId,
    tokenData.userId,
    requestId
  );
  if ('jsonrpc' in projectOrError) return projectOrError;
  const project = projectOrError;

  // ── Look up current task to get dispatch depth ──────────────────────────
  const [currentTask] = await db
    .select({
      id: schema.tasks.id,
      userId: schema.tasks.userId,
      dispatchDepth: schema.tasks.dispatchDepth,
      status: schema.tasks.status,
      missionId: schema.tasks.missionId,
      coordinationChannel: schema.tasks.coordinationChannel,
      credentialAttributionUserId: schema.tasks.credentialAttributionUserId,
      credentialAttributionProjectId: schema.tasks.credentialAttributionProjectId,
      credentialAttributionSource: schema.tasks.credentialAttributionSource,
      chatSessionId: schema.tasks.chatSessionId,
    })
    .from(schema.tasks)
    .where(
      and(eq(schema.tasks.id, tokenData.taskId), eq(schema.tasks.projectId, tokenData.projectId))
    )
    .limit(1);

  if (!currentTask || currentTask.userId !== tokenData.userId) {
    return jsonRpcError(requestId, INTERNAL_ERROR, 'Current task not found');
  }

  if (!ACTIVE_STATUSES.includes(currentTask.status)) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      `Cannot dispatch from a task in '${currentTask.status}' status`
    );
  }

  // ── Compute new depth (enforcement deferred until project overrides are resolved) ──
  const newDepth = currentTask.dispatchDepth + 1;

  const admission = await checkDispatchAdmission(db, env, {
    requestId,
    tokenData,
    description,
    currentTask,
    project,
  });
  if ('jsonrpc' in admission) return admission;
  const { taskTitle, effectiveMaxPerTask, effectiveMaxActive } = admission;

  const inheritedAttributionUserId = currentTask.credentialAttributionUserId ?? tokenData.userId;
  const inheritedAttributionSource = (currentTask.credentialAttributionSource ??
    'user') as import('@simple-agent-manager/shared').CredentialSource;
  const inheritedAttributionProjectId =
    inheritedAttributionSource === 'project'
      ? (currentTask.credentialAttributionProjectId ?? tokenData.projectId)
      : null;

  // ── Resolve agent profile ───────────────────────────────────────────────
  // Same pattern as submit.ts — resolveAgentProfile handles ID/name lookup
  // with built-in profile seeding.
  const resolvedProfile =
    agentProfileId || skillId
      ? await resolveSkillProfile(
          db,
          tokenData.projectId,
          agentProfileId,
          skillId,
          tokenData.userId,
          env
        )
      : null;
  let resourceRequirementLayers: ReturnType<typeof collectStoredResourceRequirementLayers>;
  try {
    resourceRequirementLayers = mergeResourceRequirementLayers(
      collectStoredResourceRequirementLayers({
        skill: resolvedProfile?.skillId ? resolvedProfile.resourceRequirementsJson : null,
        agentProfile:
          resolvedProfile?.agentProfileResourceRequirementsJson ??
          (resolvedProfile?.skillId ? null : resolvedProfile?.resourceRequirementsJson),
        project: project.resourceRequirementsJson,
      }),
      {
        task: resourceRequirements,
      }
    );
  } catch (err) {
    if (err instanceof ResourceRequirementsValidationError) {
      return jsonRpcError(requestId, INVALID_PARAMS, err.message);
    }
    throw err;
  }
  const persistedResourceRequirementsJson =
    firstResourceRequirementLayerJson(resourceRequirementLayers);
  const taskRunnerResourceRequirements = firstResourceRequirementLayer(resourceRequirementLayers);

  // ── Build the task description with references (+ inherited mission policies) ──
  // Explicit, else inherited: descendants share the coordinator's channel.
  const coordinationChannel =
    explicitCoordinationChannel ?? currentTask.coordinationChannel ?? null;
  const fullDescription = await buildDispatchDescription(env, {
    projectId: tokenData.projectId,
    description,
    references,
    missionId: explicitMissionId ?? currentTask.missionId ?? null,
    coordinationChannel,
    maxLength: limits.dispatchDescriptionMaxLength,
    parent: { taskId: currentTask.id, chatSessionId: currentTask.chatSessionId },
  });

  // ── Create the task ─────────────────────────────────────────────────────
  const taskId = ulid();
  // Committed in the INSERT: the ProjectOrchestrator auto-starts mission tasks
  // whose chat_session_id is NULL, so this start must own the task from its first row.
  const chatSessionId = crypto.randomUUID();
  const now = new Date().toISOString();

  // Generate branch name (CPU-only, no I/O)
  const branchPrefix = env.BRANCH_NAME_PREFIX || 'sam/';
  const branchMaxLength = parseInt(env.BRANCH_NAME_MAX_LENGTH || '60', 10);
  const branchName = generateBranchName(description, taskId, {
    prefix: branchPrefix,
    maxLength: branchMaxLength,
  });

  const placementInput: Omit<TaskStartPlacementInput, 'runtimeDecision' | 'validateLocation'> = {
    entryPoint: 'mcp-dispatch',
    taskId,
    projectId: tokenData.projectId,
    userId: tokenData.userId,
    project,
    profile: resolvedProfile,
    explicit: {
      vmSize: vmSize ?? null,
      vmSizeSource: 'task',
      provider: explicitProvider ?? null,
      vmLocation: explicitVmLocation ?? null,
      workspaceProfile: explicitWorkspaceProfile ?? null,
      devcontainerConfigName: explicitDevcontainerConfigName,
      taskMode: explicitTaskMode ?? null,
      agentType: explicitAgentType ?? null,
      runtime: explicitRuntime ?? null,
    },
    inheritedCredentialAttribution: {
      userId: inheritedAttributionUserId,
      projectId: inheritedAttributionProjectId,
      source: inheritedAttributionSource,
    },
    credentialProjectPolicy: 'inherited-or-none',
    taskModeDefault: 'task',
    resourceRequirements: resourceRequirementLayers,
  };

  let preliminaryPlacement: TaskStartPlacement;
  try {
    preliminaryPlacement = resolveTaskStartPlacement({
      ...placementInput,
      validateLocation: false,
    });
  } catch (err) {
    if (err instanceof PlacementResolutionError) {
      return jsonRpcError(requestId, INVALID_PARAMS, err.message);
    }
    throw err;
  }

  const runtimeValidationError = getRuntimeValidationError(
    params,
    preliminaryPlacement.runtime.requestedRuntime
  );
  if (runtimeValidationError) {
    return jsonRpcError(requestId, INVALID_PARAMS, runtimeValidationError);
  }
  const runtimeDecision = await resolveWorkspaceRuntime(db, env, {
    userId: preliminaryPlacement.credentialLookup.userId,
    projectId: tokenData.projectId,
    provider: preliminaryPlacement.provider,
    explicitRuntime: preliminaryPlacement.runtime.requestedRuntime,
  });
  let placement: TaskStartPlacement;
  try {
    placement = resolveTaskStartPlacement({
      ...placementInput,
      runtimeDecision,
    });
  } catch (err) {
    if (err instanceof PlacementResolutionError) {
      return jsonRpcError(requestId, INVALID_PARAMS, err.message);
    }
    throw err;
  }

  const {
    vmSize: resolvedVmSize,
    vmSizeSource,
    vmLocation: resolvedVmLocation,
    taskMode: resolvedTaskMode,
    agentType: resolvedAgentType,
    resolvedReservation,
  } = placement;
  const launchAgentType = resolvedAgentType ?? env.DEFAULT_TASK_AGENT_TYPE ?? 'opencode';
  const agentDefaults = resolveProjectAgentDefault(project.agentDefaults, launchAgentType);
  let runSettings: DispatchRunSettings;
  let agentConfigurationId: string | null;
  try {
    runSettings = resolveDispatchRunSettings(launchAgentType, runOverrides, {
      model: resolvedProfile?.model ?? agentDefaults.model,
      effort: resolvedProfile?.effort,
      systemPromptAppend: resolvedProfile?.systemPromptAppend,
    });
    agentConfigurationId = await validateRunAgentConfiguration(db, {
      userId: tokenData.userId,
      configurationId: runOverrides.agentConfigurationId,
      agentType: launchAgentType,
      profileAgentType: resolvedProfile?.agentType,
      projectId: tokenData.projectId,
      encryptionKey: env.ENCRYPTION_KEY,
    });
  } catch (error) {
    if (error instanceof AppError) {
      reportTaskRunRefusal({
        surface: 'mcp.dispatch',
        userId: tokenData.userId,
        projectId: tokenData.projectId,
        taskId: tokenData.taskId,
        agentType: launchAgentType,
      });
      return jsonRpcError(requestId, INVALID_PARAMS, error.message);
    }
    throw error;
  }
  const persistedResourceRequirementPlanJson = createPersistedTaskResourcePlanJson({
    layers: resourceRequirementLayers,
    resolvedReservation,
    requestedVmSize: resolvedVmSize,
    requestedVmSizeSource: vmSizeSource,
  });
  const isInstantRuntime = placement.runtime.isInstantRuntime;
  const executionRuntime = placement.runtime.executionRuntime;

  // Explicit branch means "continue work from this branch"; otherwise task
  // work must start on the generated output branch so VM-agent completion
  // pushes cannot land on the repository default branch.
  const checkoutBranch = explicitBranch || branchName;

  // ── Verify cloud credentials and enforce quota ──────────────────────────
  // Uses the centralized placement resolver to determine whether user,
  // project, or platform credentials back the resolved provider. Quota is
  // enforced only when platform credentials are used. Instant containers do
  // not consume cloud credentials or platform VM compute quota.
  let effectiveProvider: CredentialProvider | null = placement.provider;
  let credentialAttributionUserId =
    placement.inheritedCredentialAttribution.userId ?? placement.credentialLookup.userId;
  let credentialAttributionSource = (placement.inheritedCredentialAttribution.source ??
    'user') as CredentialSource;
  let credentialAttributionProjectId =
    credentialAttributionSource === 'project'
      ? (placement.inheritedCredentialAttribution.projectId ??
        placement.credentialLookup.projectId ??
        tokenData.projectId)
      : null;
  let capacityPoolSelection: TaskStartCapacityPoolSelection | null = null;
  let capacityPlacementSnapshot: CapacityPlacementSnapshot | null = null;
  if (!isInstantRuntime) {
    const placementResolution = await resolveTaskStartPlacementCredentialAttributionFromPlacement(
      db,
      placement,
      {
        credentialsRequiredMessage:
          'Cloud provider credentials required. The user must connect a cloud provider in Settings.',
        env,
      }
    );
    if ('error' in placementResolution) {
      return jsonRpcError(requestId, INVALID_PARAMS, placementResolution.error);
    }
    capacityPoolSelection = placementResolution.capacityPoolSelection;
    capacityPlacementSnapshot = placementResolution.capacityPlacementSnapshot;
    effectiveProvider = placementResolution.effectiveProvider;
    credentialAttributionUserId = placementResolution.credentialAttributionUserId;
    credentialAttributionProjectId = placementResolution.credentialAttributionProjectId;
    credentialAttributionSource = placementResolution.credentialAttributionSource;

    const quotaCredentialSource = placementResolution.quotaCredentialSource;
    if (quotaCredentialSource === 'platform') {
      const quotaEnforcementEnabled = env.COMPUTE_QUOTA_ENFORCEMENT_ENABLED !== 'false';
      if (quotaEnforcementEnabled) {
        const { checkQuotaForUser } = await import('../../services/compute-quotas');
        const quotaCheck = await checkQuotaForUser(db, tokenData.userId);
        if (!quotaCheck.allowed) {
          return jsonRpcError(
            requestId,
            INVALID_PARAMS,
            `Monthly compute quota exceeded. You've used ${quotaCheck.used} of ${quotaCheck.limit} vCPU-hours this month. ` +
              'Add your own cloud provider credentials in Settings or contact your admin to increase your quota.'
          );
        }
      }
    }
  }

  // Atomic persistence includes the existing project/parent dispatch limits.
  const conditionalInsertResult = await insertDispatchedTask(
    env,
    [
      taskId,
      tokenData.projectId,
      tokenData.userId,
      tokenData.taskId,
      chatSessionId,
      taskTitle,
      fullDescription,
      priority,
      newDepth,
      branchName,
      tokenData.userId,
      resolvedTaskMode,
      resolvedProfile?.profileId ?? null,
      agentConfigurationId,
      JSON.stringify({ ...runSettings, executionRuntime }),
      resolvedProfile?.skillId ?? null,
      skillId ?? null,
      explicitMissionId ?? currentTask.missionId ?? null,
      coordinationChannel,
      resolvedVmSize,
      vmSizeSource,
      persistedResourceRequirementsJson,
      persistedResourceRequirementPlanJson,
      resolvedReservation.source,
      JSON.stringify(resolvedReservation),
      credentialAttributionUserId,
      credentialAttributionProjectId,
      credentialAttributionSource,
      ...capacityPlacementSnapshotSqlValues(capacityPlacementSnapshot),
      now,
      now,
    ],
    {
      parentTaskId: tokenData.taskId,
      projectId: tokenData.projectId,
      maxPerTask: effectiveMaxPerTask,
      maxActive: effectiveMaxActive,
      missionId: explicitMissionId ?? currentTask.missionId ?? null,
    }
  );

  if (!conditionalInsertResult.meta.changes || conditionalInsertResult.meta.changes === 0) {
    log.warn('mcp.dispatch_task.atomic_limit_breach', {
      taskId,
      projectId: tokenData.projectId,
      missionId: explicitMissionId ?? currentTask.missionId ?? null,
      maxPerTask: effectiveMaxPerTask,
      maxActive: effectiveMaxActive,
    });
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      (explicitMissionId ?? currentTask.missionId)
        ? 'Dispatch admission rejected: the mission is unavailable or the concurrent dispatch limit was reached.'
        : 'Dispatch rate limit exceeded (concurrent dispatch detected). Please retry.'
    );
  }

  // Record status event: null -> queued
  const statusEventId = ulid();
  await env.DATABASE.prepare(
    `INSERT INTO task_status_events (id, task_id, from_status, to_status,
     actor_type, actor_id, reason, created_at)
     VALUES (?, ?, NULL, 'queued', 'agent', ?, ?, ?)`
  )
    .bind(
      statusEventId,
      taskId,
      tokenData.workspaceId,
      `Dispatched by agent (depth ${newDepth}, parent task ${tokenData.taskId})`,
      now
    )
    .run();

  const runtimeError = await launchDispatchRuntime({
    startRunner: (runnerEnv, runnerInput) => startTaskRunnerDO(runnerEnv, runnerInput),
    requestId,
    env,
    db,
    tokenData,
    project,
    taskId,
    chatSessionId,
    fullDescription,
    taskTitle,
    resolvedProfile,
    placement,
    runSettings,
    checkoutBranch,
    branchName,
    effectiveProvider,
    credentialAttributionUserId,
    credentialAttributionProjectId,
    credentialAttributionSource,
    capacityPoolSelection,
    taskRunnerResourceRequirements,
    execCtx,
  });
  if (runtimeError) return runtimeError;

  // ── Record activity event (best-effort) ─────────────────────────────────
  await recordDispatchActivityEvent({
    env,
    tokenData,
    taskId,
    newDepth,
    taskTitle,
    branchName,
    executionRuntime,
    runtimeReason: placement.runtime.reason,
    agentProfileId: agentProfileId ?? undefined,
    skillId: skillId ?? undefined,
    taskMode: resolvedTaskMode,
  });

  // Recompute scheduler states if the new task belongs to a mission (best-effort)
  const resolvedMissionId = explicitMissionId ?? currentTask.missionId ?? null;
  if (resolvedMissionId)
    await recomputeDispatchMissionSchedulerState(env, resolvedMissionId, taskId);

  log.info('mcp.dispatch_task.created', {
    taskId,
    sessionId: chatSessionId,
    branchName,
    parentTaskId: tokenData.taskId,
    projectId: tokenData.projectId,
    dispatchDepth: newDepth,
    runtime: executionRuntime,
    runtimeReason: placement.runtime.reason,
    vmSize: resolvedVmSize,
    vmLocation: resolvedVmLocation,
    taskMode: resolvedTaskMode,
    agentType: resolvedAgentType,
    agentProfileId: agentProfileId ?? null,
    skillId: skillId ?? null,
  });

  return buildDispatchTaskSuccessResponse({
    requestId,
    env,
    projectId: tokenData.projectId,
    taskId,
    sessionId: chatSessionId,
    executionRuntime,
    runtimeReason: placement.runtime.reason,
    branchName,
    taskTitle,
    resolvedTaskMode,
    newDepth,
    isInstantRuntime,
  });
}
