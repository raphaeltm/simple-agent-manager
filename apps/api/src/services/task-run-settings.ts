/** Shared per-run settings for agent dispatch adapters. Security policy is never an input. */
import {
  AGENT_EFFORT_LEVELS,
  AGENT_TYPE_VALUES,
  isKnownModel,
  isValidAgentType,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { TaskAgentOverrideFields } from '../schemas/tasks';
import { resolveTaskAgentOverrides } from './agent-profiles';

const RunOverrideSchema = v.object({
  ...TaskAgentOverrideFields,
  agentType: v.optional(v.string()),
  systemPromptAppend: v.optional(v.nullable(v.string())),
});

export type TaskRunOverrides = v.InferOutput<typeof RunOverrideSchema>;
const StoredRunSettingsSchema = v.object({
  ...RunOverrideSchema.entries,
  overriddenFields: v.optional(v.array(v.string())),
  executionRuntime: v.optional(v.picklist(['vm', 'cf-container'])),
});

/** Fail before effects, including when a caller bypasses the advertised tool schema. */
export function parseTaskRunOverrides(params: Record<string, unknown>): TaskRunOverrides {
  for (const field of ['permissionMode', 'githubCliPolicy', 'toolScopes']) {
    if (params[field] !== undefined)
      throw errors.badRequest(`${field} is security-related and cannot be overridden per dispatch`);
  }
  for (const field of ['maxTurns', 'timeoutMinutes']) {
    if (params[field] !== undefined)
      throw errors.badRequest(
        `${field} is not supported by this dispatch prototype; the runtimes do not enforce it consistently`
      );
  }
  const parsed = v.safeParse(RunOverrideSchema, params);
  if (!parsed.success)
    throw errors.badRequest(
      'Invalid run override: model, effort, account id and prompt addition must match their advertised types'
    );
  if (
    parsed.output.agentConfigurationId !== undefined &&
    parsed.output.agentConfigurationId !== null &&
    !parsed.output.agentConfigurationId
  ) {
    throw errors.badRequest('agentConfigurationId must be a non-empty account id');
  }
  return parsed.output;
}

export function resolveDispatchRunSettings(
  agentType: string,
  requested: TaskRunOverrides,
  inherited: Parameters<typeof resolveTaskAgentOverrides>[2] & {
    systemPromptAppend?: string | null;
  }
) {
  if (!isValidAgentType(agentType)) throw errors.badRequest('Agent type is not supported');
  const model = requested.model?.trim() || inherited.model;
  // Profiles accept provider-specific model ids. Keep that capability, but reject a
  // known model of a different agent before launch. Subscription entitlement is not
  // available locally and is still decided by the provider.
  if (model && !isKnownModel(agentType, model)) {
    const other = AGENT_TYPE_VALUES.find((agent) => isKnownModel(agent, model));
    if (other)
      throw errors.badRequest(`Model '${model}' is for ${other}, but this task runs ${agentType}`);
  }
  return {
    agentType,
    ...resolveTaskAgentOverrides(agentType, requested, inherited),
    systemPromptAppend: requested.systemPromptAppend ?? inherited.systemPromptAppend ?? null,
    overriddenFields: Object.keys(requested).filter(
      (key) => requested[key as keyof TaskRunOverrides] != null
    ),
  };
}

export type DispatchRunSettings = ReturnType<typeof resolveDispatchRunSettings>;

/** Fixed diagnostics only: untrusted models/account ids and prompts never enter logs. */
export function reportTaskRunRefusal(input: {
  surface: string;
  userId: string;
  projectId: string;
  taskId?: string;
  agentType?: string;
}) {
  log.warn('dispatch.run_selection_rejected', {
    ...input,
    agentType: input.agentType && isValidAgentType(input.agentType) ? input.agentType : undefined,
    reason: 'invalid_run_settings_or_account',
    action: 'rejected',
  });
}

/** Persisted settings are validated again when reused by retry/recovery. */
export function readTaskRunSettings(
  raw: string | null | undefined
): TaskRunOverrides & { overriddenFields?: string[]; executionRuntime?: 'vm' | 'cf-container' } {
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw errors.badRequest('Stored task run settings are invalid');
  }
  const result = v.safeParse(StoredRunSettingsSchema, value);
  if (!result.success) throw errors.badRequest('Stored task run settings are invalid');
  return result.output;
}

/** One schema fragment for MCP and the built-in SAM tool. */
export const DISPATCH_RUN_SETTING_PROPERTIES = {
  model: {
    type: 'string',
    description:
      'Model for this run, over skill, profile and project defaults. Provider-specific model ids are accepted; known models of another agent are refused.',
  },
  effort: {
    type: 'string',
    enum: [...AGENT_EFFORT_LEVELS],
    description:
      'Reasoning effort for this run. Unsupported effort for the resolved agent is refused.',
  },
  systemPromptAppend: {
    type: 'string',
    description:
      'System prompt addition for this run, replacing the skill/profile addition. Does not change tool permissions or policy.',
  },
  agentConfigurationId: {
    type: 'string',
    description:
      "Opaque account id from workspace_read accounts (built-in SAM: list_dispatch_accounts). Only the launching user's active compatible accounts. Explicit account > profile attachment > project attachment > user default. Omit for the child's own defaults; parent account overrides are not inherited.",
  },
};
