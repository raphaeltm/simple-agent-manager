/** Retry selection is shared by workspace MCP and the built-in SAM assistant. */
import type { drizzle } from 'drizzle-orm/d1';

import type * as schema from '../db/schema';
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
      'agentProfileHint' | 'skillId' | 'agentConfigurationId' | 'agentRunSettingsJson'
    >;
    project: { defaultAgentType: string | null; agentDefaults: string | null };
    params: Record<string, unknown>;
  }
) {
  const requested = parseTaskRunOverrides(input.params);
  const prior = readTaskRunSettings(input.task.agentRunSettingsJson);
  const profileHint = input.params.agentProfileId;
  if (profileHint !== undefined && (typeof profileHint !== 'string' || !profileHint.trim()))
    throw errors.badRequest('agentProfileId must be a non-empty string');
  const profile =
    input.task.agentProfileHint || input.task.skillId || profileHint
      ? await resolveSkillProfile(
          db,
          input.projectId,
          typeof profileHint === 'string' ? profileHint : input.task.agentProfileHint,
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
  const runSettings = resolveDispatchRunSettings(launchAgent, requested, {
    ...(profileHint ? {} : prior),
    model: (profileHint ? undefined : prior.model) ?? profile?.model ?? defaults.model,
    effort: (profileHint ? undefined : prior.effort) ?? profile?.effort,
    systemPromptAppend:
      (profileHint ? undefined : prior.systemPromptAppend) ?? profile?.systemPromptAppend,
  });
  const agentConfigurationId = await validateRunAgentConfiguration(db, {
    userId: input.userId,
    projectId: input.projectId,
    agentType: launchAgent,
    encryptionKey: env.ENCRYPTION_KEY,
    configurationId: requested.agentConfigurationId ?? input.task.agentConfigurationId,
  });
  runSettings.overriddenFields = [
    ...new Set([
      ...(profileHint ? [] : (prior.overriddenFields ?? [])),
      ...runSettings.overriddenFields,
    ]),
  ];
  return { profile, runSettings, agentConfigurationId, agentType: launchAgent };
}
