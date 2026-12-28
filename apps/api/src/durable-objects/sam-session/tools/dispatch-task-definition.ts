import { DISPATCH_RUN_SETTING_PROPERTIES } from '../../../services/task-run-settings';
import type { AnthropicToolDef } from '../types';

export const dispatchTaskDef: AnthropicToolDef = {
  name: 'dispatch_task',
  description:
    'Submit a task to a project — provisions a workspace and runs an AI coding agent. ' +
    'Use this when the user wants to delegate work to an agent. Returns the task ID and tracking URL.',
  input_schema: {
    type: 'object',
    properties: {
      ...DISPATCH_RUN_SETTING_PROPERTIES,
      projectId: {
        type: 'string',
        description: 'The project ID to dispatch the task to.',
      },
      description: {
        type: 'string',
        description: 'The task description / instructions for the agent.',
      },
      agentType: {
        type: 'string',
        description:
          'Agent type (e.g. "claude-code", "openai-codex"). Uses project default if omitted.',
      },
      vmSize: {
        type: 'string',
        enum: ['small', 'medium', 'large'],
        description:
          'Deprecated legacy VM size for the workspace. Prefer resourceRequirements; canonical compatibility translates legacy tiers. Uses project default if omitted.',
      },
      resourceRequirements: {
        type: 'object',
        description:
          'Modern workload requirements for this task. Known fields: minVcpu, minMemoryGb, minDiskGb, and exclusiveNode. Placement uses explicit CPU, memory, and disk reservations. Omitted fields inherit; explicit false is preserved.',
        properties: {
          minVcpu: { type: 'number', exclusiveMinimum: 0 },
          minMemoryGb: { type: 'number', exclusiveMinimum: 0 },
          minDiskGb: { type: 'number', minimum: 0 },
          exclusiveNode: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      workspaceProfile: {
        type: 'string',
        enum: ['full', 'lightweight'],
        description:
          'Workspace profile. "full" includes devcontainer build, "lightweight" skips it.',
      },
      priority: {
        type: 'number',
        description: 'Task priority (0 = normal). Higher is more urgent.',
      },
      branch: {
        type: 'string',
        description: 'Git branch to check out. Uses project default branch if omitted.',
      },
      taskMode: {
        type: 'string',
        enum: ['task', 'conversation'],
        description:
          '"task" is recommended for subtasks: the agent reports completion. "conversation" requires active lifecycle management via send_message_to_subtask.',
      },
      agentProfileId: {
        type: 'string',
        description: 'Agent profile ID or name to use for configuration.',
      },
      skillId: {
        type: 'string',
        description: 'Skill ID or name to use as the repeatable-work configuration layer.',
      },
      missionId: {
        type: 'string',
        description: 'Mission ID to associate this task with. Use after create_mission.',
      },
      parentTaskId: {
        type: 'string',
        description:
          'Parent task ID for lineage tracking. When set, the new task is grouped ' +
          'as a subtask in the UI (sidebar nesting + hierarchy button).',
      },
    },
    required: ['projectId', 'description'],
  },
};
