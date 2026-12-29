import type {
  AgentEffort,
  CredentialSource,
  ResourceRequirements,
  TaskAttachment,
  TaskMode,
} from '@simple-agent-manager/shared';
import { DEFAULT_TASK_TITLE_MAX_LENGTH } from '@simple-agent-manager/shared';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { buildVisibleInitialPrompt } from './agent-bootstrap-prompt';
import { resolveTaskAgentOverrides } from './agent-profiles';
import {
  acceptInstantSession,
  continueInstantSessionLaunch,
  type LaunchInstantSessionInput,
} from './instant-session';
import { enrichMessageWithMentions } from './mention-enrichment';
import { resolveProjectAgentDefault } from './project-agent-defaults';
import { validateRunAgentConfiguration } from './run-agent-configuration';
import type { SamDispatchReservation } from './sam-dispatch-reservation';
import type { resolveSkillProfile } from './skills';
import { instantTaskResourceFields } from './task-resource-layers';
import { transitionTaskToTerminal } from './task-terminal-transition';
import { getTaskTitleConfig, truncateTitle } from './task-title';

type Db = ReturnType<typeof drizzle<typeof schema>>;

/** The task-submit transport must preserve Instant even when it carries files or lineage. */
export async function submitInstantTask(input: {
  db: Db;
  beforeTaskEffects?: () => void;
  samReservation?: SamDispatchReservation;
  assertEffectAllowed?: () => Promise<void>;
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
  project: schema.Project;
  userId: string;
  triggeredBy?: 'user' | 'connector';
  connectorClientName?: string;
  taskId: string;
  branchName: string;
  message: string;
  profile: Awaited<ReturnType<typeof resolveSkillProfile>> | null;
  resourceRequirements?: ResourceRequirements;
  parentTaskId?: string;
  contextSummary?: string;
  historicalContext?: string;
  taskMode?: TaskMode;
  agentType?: string;
  /** One-chat model/effort; null/absent inherits from the skill/profile/project. */
  agentOverrides?: Readonly<{ model?: string | null; effort?: AgentEffort | null }>;
  /** The caller's own account chosen for this run; validated here against the agent. */
  agentConfigurationId?: string | null;
  attachments: TaskAttachment[];
  credentialAttributionUserId: string;
  credentialAttributionProjectId: string | null;
  credentialAttributionSource: CredentialSource;
  /** Already-validated open idea; `acceptInstantSession` links it before the agent starts. */
  sourceIdeaId?: string | null;
}): Promise<{ taskId: string; sessionId: string; branchName: string; status: 'queued' }> {
  const { db, env, taskId, project, userId, profile, message } = input;
  const resourceFields = instantTaskResourceFields({
    project,
    profile,
    task: input.resourceRequirements,
    taskId,
    userId,
  });
  const now = new Date().toISOString();
  const taskMode = input.taskMode ?? (profile?.taskMode === 'task' ? 'task' : 'conversation');
  const title =
    truncateTitle(message, getTaskTitleConfig(env).maxLength ?? DEFAULT_TASK_TITLE_MAX_LENGTH) ||
    'Instant task';
  const agentType =
    input.agentType ??
    profile?.agentType ??
    project.defaultAgentType ??
    env.DEFAULT_TASK_AGENT_TYPE ??
    'opencode';
  const defaults = resolveProjectAgentDefault(project.agentDefaults, agentType);
  const agentRun = resolveTaskAgentOverrides(agentType, input.agentOverrides ?? {}, {
    model: profile?.model ?? defaults.model,
    effort: profile?.effort,
  });
  // Before any task effect: an account that is not the caller's, paused, or for another agent.
  const agentConfigurationId = await validateRunAgentConfiguration(db, {
    userId,
    configurationId: input.agentConfigurationId,
    agentType,
  });
  const { enrichedMessage } = await enrichMessageWithMentions(message, db, project.id, userId, env);
  const agentPrompt = input.historicalContext
    ? `${input.historicalContext}\n\nNew user prompt:\n${enrichedMessage}`
    : enrichedMessage;
  // A rejected insert can still have committed; keep retries reserved from here.
  await input.assertEffectAllowed?.();
  input.beforeTaskEffects?.();
  await db.insert(schema.tasks).values({
    triggeredBy: input.triggeredBy ?? 'user',
    connectorClientName:
      input.triggeredBy === 'connector' ? (input.connectorClientName ?? 'Connector') : null,
    id: taskId,
    chatSessionId: input.samReservation?.sessionId,
    projectId: project.id,
    userId,
    title,
    description: agentPrompt,
    status: 'queued',
    executionStep: 'instant_persistence',
    priority: 0,
    parentTaskId: input.parentTaskId ?? null,
    agentProfileHint: profile?.profileId ?? null,
    ...resourceFields,
    skillId: profile?.skillId ?? null,
    skillHint: profile?.skillId ?? null,
    agentConfigurationId,
    taskMode,
    outputBranch: input.branchName,
    credentialAttributionUserId: input.credentialAttributionUserId,
    credentialAttributionProjectId: input.credentialAttributionProjectId,
    credentialAttributionSource: input.credentialAttributionSource,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(schema.taskStatusEvents).values({
    id: input.samReservation?.statusEventId ?? ulid(),
    taskId,
    fromStatus: null,
    toStatus: 'queued',
    actorType: 'user',
    actorId: userId,
    reason: 'Instant task submitted',
    createdAt: now,
  });
  const launch: LaunchInstantSessionInput = {
    taskId,
    chatSessionId: input.samReservation?.sessionId,
    initialMessageId: input.samReservation?.initialMessageId,
    assertLaunchAllowed: input.assertEffectAllowed,
    project,
    userId,
    taskMode,
    initialPrompt: input.historicalContext
      ? message
      : buildVisibleInitialPrompt({
          message: enrichedMessage,
          attachments: input.attachments,
          systemPromptAppend: profile?.systemPromptAppend,
        }),
    displayMessage: message,
    historicalContext: input.historicalContext
      ? buildVisibleInitialPrompt({
          message: input.historicalContext,
          attachments: input.attachments,
          systemPromptAppend: profile?.systemPromptAppend,
        })
      : undefined,
    contextSummary: input.contextSummary,
    agentType,
    agentProfileId: profile?.profileId,
    skillId: profile?.skillId ?? null,
    sourceIdeaId: input.sourceIdeaId ?? null,
    branch: input.branchName,
    attachments: input.attachments,
    overrides: {
      model: agentRun.model,
      effort: agentRun.effort,
      permissionMode: profile?.permissionMode ?? defaults.permissionMode,
    },
  };
  try {
    const accepted = await acceptInstantSession(db, env, launch);
    input.waitUntil(
      continueInstantSessionLaunch(db, env, launch, accepted).catch((error: unknown) => {
        // continueInstantSessionLaunch persists the failed task/session before rejecting.
        log.error('task_submit.instant_launch_failed', { taskId, error: String(error) });
      })
    );
    return {
      taskId,
      sessionId: accepted.chatSessionId,
      branchName: input.branchName,
      status: 'queued',
    };
  } catch (error) {
    if (input.samReservation) throw error;
    await transitionTaskToTerminal(env, {
      taskId,
      projectId: project.id,
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      source: 'task_submit.instant_acceptance',
      executionStep: 'launch_failed',
      fillMissingStartedAt: false,
      stopWorkspace: false,
    });
    throw error;
  }
}
