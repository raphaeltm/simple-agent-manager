/** Launch an already-admitted dispatch, with consistent failure recording for both runtimes. */
import type { CredentialProvider, VMSize } from '@simple-agent-manager/shared';
import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import type {
  TaskStartCapacityPoolSelection,
  TaskStartPlacement,
} from '../../services/placement-resolver';
import { resolveProjectAgentDefault } from '../../services/project-agent-defaults';
import * as projectDataService from '../../services/project-data';
import type { resolveSkillProfile } from '../../services/skills';
import { markTaskFailedIfNonTerminal } from '../../services/task-failure';
import type { DispatchRunSettings } from '../../services/task-run-settings';
import type { startTaskRunnerDO } from '../../services/task-runner-do';
import { requireRepositoryOwnerAccess } from '../projects/_helpers';
import { INTERNAL_ERROR, jsonRpcError, type JsonRpcResponse, type McpTokenData } from './_helpers';
import { type DispatchExecutionContext, launchDispatchedInstantSession } from './dispatch-instant';

type RunnerInput = Parameters<typeof startTaskRunnerDO>[1];
interface LaunchInput {
  /** The dispatch entry point owns admission and the external runner start. */
  startRunner: typeof startTaskRunnerDO;
  requestId: string | number | null;
  env: Env;
  db: ReturnType<typeof drizzle<typeof schema>>;
  tokenData: McpTokenData;
  project: schema.Project;
  taskId: string;
  chatSessionId: string;
  fullDescription: string;
  taskTitle: string;
  resolvedProfile: Awaited<ReturnType<typeof resolveSkillProfile>> | null;
  placement: TaskStartPlacement;
  runSettings: DispatchRunSettings;
  checkoutBranch: string;
  branchName: string;
  effectiveProvider: CredentialProvider | null;
  credentialAttributionUserId: RunnerInput['credentialAttributionUserId'];
  credentialAttributionProjectId: RunnerInput['credentialAttributionProjectId'];
  credentialAttributionSource: RunnerInput['credentialAttributionSource'];
  capacityPoolSelection: TaskStartCapacityPoolSelection | null;
  taskRunnerResourceRequirements: RunnerInput['resourceRequirements'];
  execCtx?: DispatchExecutionContext;
}
export async function launchDispatchRuntime(input: LaunchInput): Promise<JsonRpcResponse | null> {
  return input.placement.runtime.isInstantRuntime
    ? launchInstantDispatch(input)
    : launchVmDispatch(input);
}

async function launchInstantDispatch(input: LaunchInput): Promise<JsonRpcResponse | null> {
  const {
    requestId,
    env,
    db,
    tokenData,
    project,
    taskId,
    chatSessionId,
    fullDescription,
    resolvedProfile,
    placement,
    runSettings,
    checkoutBranch,
    execCtx,
  } = input;
  const { agentType: resolvedAgentType, taskMode: resolvedTaskMode } = placement;
  // Same fail-fast repo-access re-verification as the VM branch below and the
  // browser Instant path (chat-start.ts) — a user whose GitHub access was
  // revoked must not be able to spawn a cloning container via dispatch.
  try {
    await requireRepositoryOwnerAccess(env, db, project, tokenData.userId, 'mcp-dispatch');
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await markTaskFailedIfNonTerminal(
      env.DATABASE,
      taskId,
      `Repository access check failed: ${errorMsg}`,
      {
        env,
        projectId: tokenData.projectId,
        source: 'mcp.dispatch_task.instant_access_check',
      }
    );
    log.error('mcp.dispatch_task.instant_access_check_failed', {
      taskId,
      projectId: tokenData.projectId,
      error: errorMsg,
    });
    return jsonRpcError(requestId, INTERNAL_ERROR, `Failed to launch instant session: ${errorMsg}`);
  }
  await launchDispatchedInstantSession(
    db,
    env,
    {
      taskId,
      chatSessionId,
      project,
      userId: tokenData.userId,
      fullDescription,
      agentType: resolvedAgentType ?? env.DEFAULT_TASK_AGENT_TYPE ?? 'opencode',
      agentProfileId: resolvedProfile?.profileId ?? null,
      skillId: resolvedProfile?.skillId ?? null,
      branch: checkoutBranch,
      taskMode: resolvedTaskMode,
      systemPromptAppend: runSettings.systemPromptAppend,
      overrides: {
        model: runSettings.model,
        effort: runSettings.effort,
        permissionMode:
          resolvedProfile?.permissionMode ??
          resolveProjectAgentDefault(project.agentDefaults, resolvedAgentType).permissionMode,
      },
    },
    execCtx
  );
  return null;
}

async function launchVmDispatch(input: LaunchInput): Promise<JsonRpcResponse | null> {
  const {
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
  } = input;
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
  let sessionId: string | undefined;

  // ── Create chat session and persist initial message ─────────────────────
  try {
    sessionId = await projectDataService.createSession(
      env,
      tokenData.projectId,
      null, // workspaceId — linked later by TaskRunner DO
      taskTitle,
      taskId,
      tokenData.userId,
      chatSessionId
    );

    // Persist the description as the initial user message
    await projectDataService.persistMessage(
      env,
      tokenData.projectId,
      sessionId,
      'user',
      fullDescription,
      null
    );
  } catch (err) {
    // Session creation failed — mark task as failed
    const errorMsg = err instanceof Error ? err.message : String(err);
    await markTaskFailedIfNonTerminal(
      env.DATABASE,
      taskId,
      `Session creation failed: ${errorMsg}`,
      {
        env,
        projectId: tokenData.projectId,
        source: 'mcp.dispatch_task.session_creation',
      }
    );
    log.error('mcp.dispatch_task.session_failed', {
      taskId,
      projectId: tokenData.projectId,
      error: errorMsg,
    });
    return jsonRpcError(requestId, INTERNAL_ERROR, `Failed to create chat session: ${errorMsg}`);
  }

  if (!sessionId) {
    return jsonRpcError(requestId, INTERNAL_ERROR, 'Failed to create chat session');
  }
  // ── Start TaskRunner DO ─────────────────────────────────────────────────
  // Look up user's githubId for noreply email fallback
  const [userRow] = await db
    .select({
      name: schema.users.name,
      email: schema.users.email,
      githubId: schema.users.githubId,
    })
    .from(schema.users)
    .where(eq(schema.users.id, tokenData.userId))
    .limit(1);

  try {
    await requireRepositoryOwnerAccess(env, db, project, tokenData.userId, 'mcp-dispatch');
    await input.startRunner(env, {
      taskId,
      projectId: tokenData.projectId,
      userId: tokenData.userId,
      vmSize: resolvedVmSize,
      vmLocation: resolvedVmLocation,
      branch: checkoutBranch,
      defaultBranch: project.defaultBranch,
      userName: userRow?.name ?? null,
      userEmail: userRow?.email ?? null,
      githubId: userRow?.githubId ?? null,
      taskTitle,
      taskDescription: fullDescription,
      repository: project.repository,
      installationId: project.installationId,
      outputBranch: branchName,
      projectDefaultVmSize: project.defaultVmSize as VMSize | null,
      chatSessionId: sessionId,
      agentType: resolvedAgentType,
      workspaceProfile: resolvedWorkspaceProfile,
      devcontainerConfigName: resolvedDevcontainerConfigName,
      cloudProvider: placement.provider ?? effectiveProvider,
      explicitVmLocation: placement.explicitVmLocation === true,
      credentialAttributionUserId,
      credentialAttributionProjectId,
      credentialAttributionSource,
      taskMode: resolvedTaskMode,
      // Resolution chain: agent profile > project.agentDefaults[agentType] > null (VM agent
      // falls through to user agent_settings via callback, then platform default).
      model: runSettings.model,
      effort: runSettings.effort,
      permissionMode:
        resolvedProfile?.permissionMode ??
        resolveProjectAgentDefault(project.agentDefaults, resolvedAgentType).permissionMode,
      // OpenCode settings: VM agent fetches user-level settings via callback
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: runSettings.systemPromptAppend,
      agentProfileHint: resolvedProfile?.profileId ?? null,
      projectScaling: {
        taskExecutionTimeoutMs: project.taskExecutionTimeoutMs ?? null,
        nodeCpuThresholdPercent: project.nodeCpuThresholdPercent ?? null,
        nodeMemoryThresholdPercent: project.nodeMemoryThresholdPercent ?? null,
        warmNodeTimeoutMs: project.warmNodeTimeoutMs ?? null,
      },
      resolvedReservation,
      capacityPoolSelection,
      vmSizeSource,
      resourceRequirements: taskRunnerResourceRequirements,
    });
  } catch (err) {
    // TaskRunner DO startup failed — mark task as failed
    const errorMsg = err instanceof Error ? err.message : String(err);
    await markTaskFailedIfNonTerminal(
      env.DATABASE,
      taskId,
      `Task runner startup failed: ${errorMsg}`,
      {
        env,
        projectId: tokenData.projectId,
        source: 'mcp.dispatch_task.task_runner_startup',
        sessionId,
      }
    );
    log.error('mcp.dispatch_task.do_startup_failed', {
      taskId,
      projectId: tokenData.projectId,
      error: errorMsg,
    });
    await projectDataService.stopSession(env, tokenData.projectId, sessionId).catch((e) => {
      log.error('mcp.dispatch_task.orphaned_session_stop_failed', {
        projectId: tokenData.projectId,
        sessionId,
        error: String(e),
      });
    });
    return jsonRpcError(requestId, INTERNAL_ERROR, `Failed to start task runner: ${errorMsg}`);
  }
  return null;
}
