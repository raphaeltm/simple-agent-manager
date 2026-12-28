import { isAgentEffort, type VMSize } from '@simple-agent-manager/shared';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { ulid } from '../lib/ulid';
import { isSessionRecoverySourceTaskGuardValid } from './session-recovery-authority';
import type { RecoveryContext } from './session-recovery-context';
import {
  evictionRecoveryFenceMatches,
  type SessionRecoveryOptions,
} from './session-recovery-eviction';
import {
  asVmSize,
  asWorkspaceProfile,
  type RecoveryPlacementResolution,
  snapshotAgentType,
} from './session-recovery-request';
import { SourceTaskNotWakeableError } from './session-recovery-task-guard';
import { parseSessionRuntimeContract } from './session-runtime-contract';
import { sleptFallbackRecord } from './session-sleep-episode';
import {
  SESSION_RECOVERY_INITIAL_PROMPT,
  sessionRecoveryInitialPrompt,
  type SessionRecoveryNextStep,
  sessionRecoveryRestoredPrompt,
} from './session-sleep-fallback-messages';
import type { SessionRecoverySourceTaskGuard } from './session-snapshots';
import { readTaskRunSettings } from './task-run-settings';
import { startTaskRunnerDO } from './task-runner-do';

export { SESSION_RECOVERY_INITIAL_PROMPT };

// Mode describes the conversation, not whether its last turn was interrupted.
function recoveryNextStep(options: SessionRecoveryOptions): SessionRecoveryNextStep {
  return options.wakeCause === 'runtime_lost' && options.interruptedWork !== false
    ? 'continue_assigned_task'
    : 'answer_queued_message';
}

export async function startRecoveryTask(
  env: Env,
  context: RecoveryContext,
  task: schema.Task,
  chatSessionId: string,
  placementResolution: RecoveryPlacementResolution,
  sourceTaskGuard?: SessionRecoverySourceTaskGuard,
  options: SessionRecoveryOptions = {},
  recoveryAttemptId: string = ulid()
): Promise<void> {
  const db = drizzle(env.DATABASE, { schema });
  if (['completed', 'failed', 'cancelled'].includes(task.status)) {
    throw new Error(`Recovery task is already ${task.status}`);
  }
  if (
    sourceTaskGuard &&
    !(await isSessionRecoverySourceTaskGuardValid(env.DATABASE, sourceTaskGuard))
  ) {
    throw new SourceTaskNotWakeableError();
  }
  if (task.status === 'in_progress') return;

  const contract = parseSessionRuntimeContract(context.snapshot.runtimeContractJson);
  const storedRun = readTaskRunSettings(task.agentRunSettingsJson);
  const hasStoredRun = task.agentRunSettingsJson != null;
  const taskMode =
    contract?.taskContext?.taskMode ?? (task.taskMode === 'task' ? 'task' : 'conversation');
  const nextStep = recoveryNextStep(options);
  const profile = task.agentProfileHint
    ? await db
        .select()
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, task.agentProfileHint))
        .get()
    : null;
  const profileEffort = isAgentEffort(profile?.effort) ? profile.effort : null;
  const fallbackRun = hasStoredRun
    ? {
        model: storedRun.model ?? null,
        effort: storedRun.effort ?? null,
        systemPromptAppend: storedRun.systemPromptAppend ?? null,
      }
    : {
        model: profile?.model ?? null,
        effort: profileEffort,
        systemPromptAppend: profile?.systemPromptAppend ?? null,
      };

  if (
    sourceTaskGuard &&
    !(await isSessionRecoverySourceTaskGuardValid(env.DATABASE, sourceTaskGuard))
  ) {
    throw new SourceTaskNotWakeableError();
  }

  if (options.evictionFence && !(await evictionRecoveryFenceMatches(env, options.evictionFence))) {
    throw Object.assign(new Error('Eviction generation changed before TaskRunner start'), {
      permanent: true,
    });
  }

  await startTaskRunnerDO(
    env,
    {
      taskId: task.id,
      projectId: context.project.id,
      userId: context.snapshot.userId,
      vmSize: asVmSize(context.workspace.vmSize),
      vmLocation: placementResolution.placement.vmLocation,
      branch: context.workspace.branch || context.project.defaultBranch,
      defaultBranch: context.project.defaultBranch,
      preferredNodeId: null,
      excludedNodeId: options.excludedNodeId ?? null,
      sleptIn: { workspaceId: context.workspace.id, nodeId: context.workspace.nodeId },
      userName: context.user.name,
      userEmail: context.user.email,
      githubId: context.user.githubId,
      taskTitle: task.title,
      taskDescription: sessionRecoveryInitialPrompt(
        sleptFallbackRecord(context.snapshot),
        nextStep
      ),
      repository: context.project.repository,
      installationId: context.project.installationId,
      outputBranch: task.outputBranch,
      projectDefaultVmSize: context.project.defaultVmSize as VMSize | null,
      chatSessionId,
      agentType:
        snapshotAgentType(context.snapshot) ??
        storedRun.agentType ??
        profile?.agentType ??
        context.project.defaultAgentType ??
        null,
      workspaceProfile: asWorkspaceProfile(context.workspace.workspaceProfile),
      devcontainerConfigName: context.workspace.devcontainerConfigName,
      cloudProvider:
        placementResolution.placement.provider ?? placementResolution.effectiveProvider,
      explicitVmLocation: placementResolution.placement.explicitVmLocation === true,
      credentialAttributionUserId: placementResolution.credentialAttributionUserId,
      credentialAttributionProjectId: placementResolution.credentialAttributionProjectId,
      credentialAttributionSource: placementResolution.credentialAttributionSource,
      taskMode,
      model: contract ? contract.model : fallbackRun.model,
      effort: contract ? contract.effort : fallbackRun.effort,
      permissionMode: contract?.permissionMode ?? 'default',
      opencodeProvider: contract?.opencodeProvider ?? null,
      opencodeBaseUrl: contract?.opencodeBaseUrl ?? null,
      systemPromptAppend: fallbackRun.systemPromptAppend,
      agentProfileHint: task.agentProfileHint,
      skillId: task.skillId,
      projectScaling: {
        taskExecutionTimeoutMs: context.project.taskExecutionTimeoutMs,
        nodeCpuThresholdPercent: context.project.nodeCpuThresholdPercent,
        nodeMemoryThresholdPercent: context.project.nodeMemoryThresholdPercent,
        warmNodeTimeoutMs: context.project.warmNodeTimeoutMs,
      },
      resolvedReservation: placementResolution.placement.resolvedReservation,
      capacityPoolSelection: placementResolution.capacityPoolSelection,
      vmSizeSource: placementResolution.placement.vmSizeSource,
      resumeSnapshotChatSessionId: chatSessionId,
      restoredSessionPrompt: sessionRecoveryRestoredPrompt(nextStep),
      evictionFence: options.evictionFence ?? null,
      recoverySourceTaskId: sourceTaskGuard?.taskId ?? null,
      recoveryAttemptId,
      retrySourceTaskId: null,
      projectEventWakeGuard: sourceTaskGuard?.projectEventWake ?? null,
      recoveryRequiredProjectMemberId: sourceTaskGuard?.requiredProjectMemberId ?? null,
      ...(sourceTaskGuard?.providerLimitApproval
        ? { providerLimitRecoveryApproval: sourceTaskGuard.providerLimitApproval }
        : {}),
    },
    { reactivate: true }
  );
}
