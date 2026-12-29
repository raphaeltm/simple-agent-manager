/** Retry selection is shared by workspace MCP and the built-in SAM assistant. */
import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { errors } from '../middleware/error';
import { resolveProjectAgentDefault } from './project-agent-defaults';
import { validateRunAgentConfiguration } from './run-agent-configuration';
import { resolveSkillProfile } from './skills';
import {
  parseTaskRunOverrides,
  readTaskRunSettings,
  resolveDispatchRunSettings,
} from './task-run-settings';

type Db = ReturnType<typeof drizzle<typeof schema>>;
export async function resolveRetriedTaskRun(
  db: Db,
  env: Env,
  input: {
    userId: string;
    projectId: string;
    task: Pick<
      schema.Task,
      | 'agentProfileHint'
      | 'skillId'
      | 'agentConfigurationId'
      | 'agentRunSettingsJson'
      | 'workspaceId'
    >;
    project: { defaultAgentType: string | null; agentDefaults: string | null };
    params: Record<string, unknown>;
  }
) {
  const requested = parseTaskRunOverrides(input.params);
  const prior = readTaskRunSettings(input.task.agentRunSettingsJson);
  const workspace = input.task.workspaceId
    ? await db
        .select({ runtime: schema.nodes.runtime })
        .from(schema.workspaces)
        .innerJoin(schema.nodes, eq(schema.nodes.id, schema.workspaces.nodeId))
        .where(eq(schema.workspaces.id, input.task.workspaceId))
        .get()
    : null;
  if (prior.executionRuntime === 'cf-container' || workspace?.runtime === 'cf-container') {
    throw errors.badRequest(
      'Instant retry is not supported by this prototype. Dispatch a new Instant task with the desired settings and account; retry_subtask currently starts VM tasks only.'
    );
  }
  const profileHint = input.params.agentProfileId;
  if (profileHint !== undefined && (typeof profileHint !== 'string' || !profileHint.trim()))
    throw errors.badRequest('agentProfileId must be a non-empty string');
  const selectedProfileHint =
    typeof profileHint === 'string' ? profileHint : input.task.agentProfileHint;
  const profile =
    input.task.agentProfileHint || input.task.skillId || profileHint
      ? await resolveSkillProfile(
          db,
          input.projectId,
          selectedProfileHint,
          input.task.skillId,
          input.userId,
          env,
          { allowLegacyAgentTypeHint: !profileHint }
        )
      : null;
  // An explicit new profile opts into its settings; an ordinary retry keeps the
  // resolved settings from the previous run even if defaults changed meanwhile.
  const agentType = profileHint ? profile?.agentType : (prior.agentType ?? profile?.agentType);
  const launchAgent =
    requested.agentType ??
    agentType ??
    input.project.defaultAgentType ??
    env.DEFAULT_TASK_AGENT_TYPE ??
    'opencode';
  const defaults = resolveProjectAgentDefault(input.project.agentDefaults, launchAgent);
  const keepPrior = !profileHint && input.task.agentRunSettingsJson != null;
  const runSettings = resolveDispatchRunSettings(launchAgent, requested, {
    ...(profileHint ? {} : prior),
    model: keepPrior ? (prior.model ?? null) : (profile?.model ?? defaults.model),
    effort: keepPrior ? (prior.effort ?? null) : profile?.effort,
    systemPromptAppend: keepPrior
      ? (prior.systemPromptAppend ?? null)
      : profile?.systemPromptAppend,
  });
  const agentConfigurationId = await validateRunAgentConfiguration(db, {
    userId: input.userId,
    projectId: input.projectId,
    agentType: launchAgent,
    // A retained run keeps its saved agent even if the profile was edited.
    // Explicit profile selection still validates the newly selected profile.
    profileAgentType: keepPrior ? launchAgent : profile?.agentType,
    encryptionKey: env.ENCRYPTION_KEY,
    configurationId: requested.agentConfigurationId ?? input.task.agentConfigurationId,
  });
  runSettings.overriddenFields = [
    ...new Set([
      ...(profileHint ? [] : (prior.overriddenFields ?? [])),
      ...runSettings.overriddenFields,
    ]),
  ];
  return {
    profile,
    runSettings: { ...runSettings, executionRuntime: 'vm' as const },
    agentConfigurationId,
    agentType: launchAgent,
  };
}
