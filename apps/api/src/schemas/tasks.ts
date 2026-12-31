import {
  AGENT_EFFORT_LEVELS,
  DEVCONTAINER_CONFIG_NAME_MAX_LENGTH,
  DEVCONTAINER_CONFIG_NAME_REGEX,
  TASK_EXECUTION_STEPS,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { MAX_RESOURCE_ID_LENGTH } from './_validator';

/** Bound on an echoed account id; see `agentConfigurationId` below. */
const RUN_AGENT_CONFIGURATION_ID_MAX_LENGTH = 1024;
import { AGENT_SETTINGS_VALIDATION_DEFAULTS } from './agent-settings';
import { ResourceRequirementsSchema } from './resource-requirements';

const VMSizeSchema = v.picklist(['small', 'medium', 'large']);
const VMLocationSchema = v.string();
const WorkspaceProfileSchema = v.picklist(['full', 'lightweight']);
const CredentialProviderSchema = v.picklist([
  'hetzner',
  'scaleway',
  'gcp',
  'vultr',
  'infomaniak',
  'digitalocean',
  'upcloud',
]);
const TaskModeSchema = v.picklist(['task', 'conversation']);
const TaskStatusSchema = v.picklist([
  'draft',
  'ready',
  'queued',
  'delegated',
  'in_progress',
  'sleeping',
  'completed',
  'failed',
  'cancelled',
]);
const TaskExecutionStepSchema = v.picklist(TASK_EXECUTION_STEPS);

const GitPushResultSchema = v.object({
  pushed: v.boolean(),
  commitSha: v.nullable(v.string()),
  branchName: v.nullable(v.string()),
  prUrl: v.nullable(v.string()),
  prNumber: v.nullable(v.number()),
  hasUncommittedChanges: v.boolean(),
  error: v.nullable(v.string()),
});

export const TaskAttachmentSchema = v.object({
  uploadId: v.string(),
  filename: v.string(),
  size: v.number(),
  contentType: v.string(),
});

/** Devcontainer config name — alphanumeric, hyphens, underscores, max length from shared constants. */
const DevcontainerConfigNameSchema = v.pipe(
  v.string(),
  v.regex(
    DEVCONTAINER_CONFIG_NAME_REGEX,
    'Config name must be alphanumeric with hyphens/underscores'
  ),
  v.maxLength(
    DEVCONTAINER_CONFIG_NAME_MAX_LENGTH,
    `Config name must be at most ${DEVCONTAINER_CONFIG_NAME_MAX_LENGTH} characters`
  )
);

/**
 * One-chat model and effort overrides, shared by task submit and Instant chat start. Whether
 * the effort is supported is checked against the resolved agent by `resolveTaskAgentOverrides`.
 */
export const TaskAgentOverrideFields = {
  model: v.optional(
    v.nullable(
      v.pipe(v.string(), v.trim(), v.maxLength(AGENT_SETTINGS_VALIDATION_DEFAULTS.maxModelLength))
    )
  ),
  effort: v.optional(v.nullable(v.picklist(AGENT_EFFORT_LEVELS))),
  /**
   * The caller's own agent account (`cc_configurations.id`) for this run, over the profile's.
   * Checked against the stored row by `validateRunAgentConfiguration`, which is the real
   * validation; the cap only bounds the string. It is not the 128-char resource-id cap:
   * ids from the 2026-06 composable-credentials backfill run past 200 characters.
   */
  agentConfigurationId: v.optional(
    v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(RUN_AGENT_CONFIGURATION_ID_MAX_LENGTH)))
  ),
};

export const SubmitTaskSchema = v.object({
  message: v.string(),
  vmSize: v.optional(VMSizeSchema),
  vmLocation: v.optional(VMLocationSchema),
  nodeId: v.optional(v.string()),
  agentType: v.optional(v.string()),
  workspaceProfile: v.optional(WorkspaceProfileSchema),
  devcontainerConfigName: v.optional(v.nullable(DevcontainerConfigNameSchema)),
  provider: v.optional(CredentialProviderSchema),
  parentTaskId: v.optional(v.string()),
  contextSummary: v.optional(v.string()),
  sourceSessionId: v.optional(v.string()),
  taskMode: v.optional(TaskModeSchema),
  agentProfileId: v.optional(v.string()),
  skillId: v.optional(v.string()),
  attachments: v.optional(v.array(TaskAttachmentSchema)),
  resourceRequirements: v.optional(v.nullable(ResourceRequirementsSchema)),
  ...TaskAgentOverrideFields,
  /** An open idea in this project this work starts from; linked before the agent starts. */
  sourceIdeaId: v.optional(v.pipe(v.string(), v.maxLength(MAX_RESOURCE_ID_LENGTH))),
});

export const CreateTaskSchema = v.object({
  title: v.string(),
  description: v.optional(v.string()),
  priority: v.optional(v.number()),
  parentTaskId: v.optional(v.string()),
  agentProfileHint: v.optional(v.string()),
});

export const UpdateTaskSchema = v.object({
  title: v.optional(v.string()),
  description: v.optional(v.string()),
  priority: v.optional(v.number()),
  parentTaskId: v.optional(v.nullable(v.string())),
});

export const UpdateTaskStatusSchema = v.object({
  /** Runtime callback routing identity; public callers cannot grant startup preservation. */
  startupAgentSessionId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  /**
   * Beside `agent_start_failed`: whether an agent in the workspace ever accepted a prompt. Any type
   * is let through so that an odd value cannot refuse the failure report; only an exact `false`
   * counts (`own-machine-start-failure.ts`), and an older machine program sends nothing.
   */
  priorPromptAccepted: v.optional(v.unknown()),
  toStatus: v.optional(TaskStatusSchema),
  executionStep: v.optional(TaskExecutionStepSchema),
  reason: v.optional(v.string()),
  outputSummary: v.optional(v.string()),
  outputBranch: v.optional(v.string()),
  outputPrUrl: v.optional(v.string()),
  errorMessage: v.optional(v.string()),
  promptSucceeded: v.optional(v.boolean()),
  promptStartedAt: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))
  ),
  providerLimitAgentSessionId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  providerLimitPromptAttemptId: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))
  ),
  providerLimitCredentialGeneration: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  providerLimitResetsAt: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(8_640_000_000_000_000))
  ),
  gitPushResult: v.optional(GitPushResultSchema),
});

export const CreateTaskDependencySchema = v.object({
  dependsOnTaskId: v.string(),
});

export const DelegateTaskSchema = v.object({
  workspaceId: v.string(),
});

export const RunTaskSchema = v.object({
  vmSize: v.optional(VMSizeSchema),
  vmLocation: v.optional(VMLocationSchema),
  workspaceProfile: v.optional(WorkspaceProfileSchema),
  devcontainerConfigName: v.optional(v.nullable(DevcontainerConfigNameSchema)),
  nodeId: v.optional(v.string()),
  branch: v.optional(v.string()),
  resourceRequirements: v.optional(v.nullable(ResourceRequirementsSchema)),
});

export const RequestAttachmentUploadSchema = v.object({
  filename: v.string(),
  size: v.number(),
  contentType: v.string(),
});
