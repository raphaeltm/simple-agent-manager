/**
 * MCP tool definitions — task lifecycle, dispatch, and notification tools.
 */

import { DISPATCH_RUN_SETTING_PROPERTIES } from '../../services/task-run-settings';
import {
  nullableMcpProperty,
  resourceRequirementsMcpProperty,
} from './tool-definitions-shared-fields';

export const TASK_LIFECYCLE_TOOLS = [
  {
    name: 'associate_pull_request',
    description:
      'Record an explicit PR association for the calling active task, including release artifacts assigned after dispatch. Multiple PRs are supported. Requires current project task:write access. Append-only evidence never grants merge or cleanup authority; held artifacts remain held. A continuation may name a terminal previousTaskId with exact prior PR evidence; active or held competing owners block reassignment. Uses existing authorized GitHub access to verify the current PR head branch; missing access or a stale branch hint refuses the claim. Unrelated active branches remain independent.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        prUrl: { type: 'string', description: 'Exact GitHub PR URL in this project repository.' },
        prHeadBranch: {
          type: 'string',
          description:
            'Expected current PR head branch. Must match a fresh authorized GitHub read; caller input is not ownership proof.',
        },
        disposition: {
          type: 'string',
          enum: ['owned', 'held'],
          description: 'owned for assigned work; held for an artifact that must be preserved.',
        },
        reason: {
          type: 'string',
          description:
            'Assignment/authorization evidence; does not itself grant release authority.',
        },
        previousTaskId: {
          type: 'string',
          description:
            'Optional same-user, same-project terminal predecessor with exact PR evidence, for an explicitly authorized continuation.',
        },
      },
      required: ['prUrl', 'prHeadBranch', 'disposition', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_pull_request_associations',
    description:
      'Read explicit PR associations in this project, including held artifacts and inactive owner history. Requires an active task and current task:read access. No absence or association grants takeover, merge or cleanup authority.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        prUrl: {
          type: 'string',
          description: 'Optional exact GitHub PR URL in this project repository.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description:
            'Page size, bounded by the configured task list maximum. Defaults to the task list page size.',
        },
        cursor: {
          type: 'object',
          description:
            'Pass nextCursor from the previous page with the same prUrl filter. Read all pages before drawing conclusions; absence never authorizes takeover.',
          properties: { prUrl: { type: 'string' }, taskId: { type: 'string' } },
          required: ['prUrl', 'taskId'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },

  {
    name: 'get_instructions',
    description:
      'You MUST call this tool before starting any work. It provides your task context, project information, and instructions for reporting progress.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_task_status',
    description:
      'Report incremental progress on your current task. Call this when you complete a checklist item or reach a milestone.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        message: {
          type: 'string',
          description: 'Progress update message describing what was completed',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'complete_task',
    description:
      'Mark the current task as completed. Call this after all work is done and changes are pushed. ' +
      'Optionally include structured evidence describing tests, staging checks, CI, manual verification, or notes. ' +
      'When work has a pull request, pass its URL as evidence.prUrl so it is saved on the task.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        summary: {
          type: 'string',
          description: 'Brief summary of what was accomplished',
        },
        evidence: {
          type: 'object',
          description:
            'Optional structured completion evidence. Malformed evidence rejects the whole completion request.',
          properties: {
            testsRun: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  command: { type: 'string' },
                  passed: { type: 'boolean' },
                  detail: { type: 'string' },
                },
                required: ['command', 'passed'],
                additionalProperties: false,
              },
            },
            verifications: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: {
                    type: 'string',
                    enum: ['test', 'staging', 'manual', 'ci', 'other'],
                  },
                  description: { type: 'string' },
                  evidence: { type: 'string' },
                },
                required: ['kind', 'description'],
                additionalProperties: false,
              },
            },
            prUrl: {
              type: 'string',
              description:
                'Pull request URL for the completed work. This is persisted as the task output PR URL.',
            },
            notes: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  // ─── Task dispatch (agent-to-agent) ────────────────────────────────────
  {
    name: 'dispatch_task',
    description:
      'Dispatch a new task to another agent in the current project. Use this to spawn parallel work, delegate sub-tasks, or follow up on findings. Runtime follows the selected skill/profile unless explicitly overridden; cf-container starts an Instant session without VM sizing. Rate-limited: max dispatch depth, per-task limit, and per-project active limit apply.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        description: {
          type: 'string',
          description:
            'Task description — synthesize context from your conversation into a clear, actionable brief. Do NOT dump raw conversation history.',
        },
        vmSize: {
          type: 'string',
          description:
            'Deprecated legacy VM size for the dispatched task (small, medium, large). Prefer resourceRequirements; the canonical compatibility adapter translates legacy tiers. Defaults to project default.',
          enum: ['small', 'medium', 'large'],
        },
        resourceRequirements: resourceRequirementsMcpProperty({
          nullable: false,
          description:
            'Modern workload requirements for the dispatched task. Known fields: minVcpu, minMemoryGb, minDiskGb, exclusiveNode, and requiredOs. Placement uses explicit CPU, memory, and disk reservations. Omitted fields inherit; explicit false is preserved.',
        }),
        runtime: {
          type: 'string',
          enum: ['vm', 'cf-container'],
          description:
            'Execution runtime override. "cf-container" launches an instant Cloudflare container (fast start, no cloud credential needed, no VM sizing). Defaults to skill/profile runtime, else VM.',
        },
        priority: {
          type: 'number',
          description: 'Task priority (0 = default). Higher values = higher priority.',
        },
        references: {
          type: 'array',
          items: { type: 'string' },
          description:
            'File paths, spec references, or URLs to include as context for the dispatched agent.',
        },
        branch: {
          type: 'string',
          description:
            "Git branch for the new workspace to check out. Defaults to the project's default branch (usually main). Only set this if you have already pushed the branch to the remote.",
        },
        agentProfileId: {
          type: 'string',
          description:
            'Agent profile ID or name to use. Profile settings (model, permissionMode, agentType, resourceRequirements, deprecated vmSize, etc.) override project defaults but are overridden by explicit task-level fields.',
        },
        ...DISPATCH_RUN_SETTING_PROPERTIES,
        skillId: {
          type: 'string',
          description:
            'Skill ID or name to use as the repeatable-work configuration layer. Skill settings override profile settings.',
        },
        taskMode: {
          type: 'string',
          description:
            'Task execution mode. "task" is recommended for subtasks and reports completion. "conversation" requires active lifecycle management via send_message_to_subtask.',
          enum: ['task', 'conversation'],
        },
        agentType: {
          type: 'string',
          description:
            'Agent type to use (e.g., "claude-code", "openai-codex"). Defaults to profile or project default.',
        },
        workspaceProfile: {
          type: 'string',
          description:
            'Workspace provisioning profile. "full" includes full devcontainer build. "lightweight" skips it for faster startup.',
          enum: ['full', 'lightweight'],
        },
        devcontainerConfigName: nullableMcpProperty({
          type: 'string',
          description:
            'Devcontainer config name — a subdirectory under .devcontainer/ (e.g., "data-science"). Null or omitted means auto-discover default config. Only relevant when workspaceProfile is "full".',
        }),
        provider: {
          type: 'string',
          description:
            'Cloud provider for auto-provisioned nodes (e.g., "hetzner", "scaleway", "gcp", "vultr", "digitalocean"). Omit to let the effective compute pool choose; set only to restrict this one task to a provider.',
        },
        vmLocation: {
          type: 'string',
          description:
            'VM location/datacenter. Must be valid for the selected provider. Omit to let the effective compute pool choose; set only to restrict this one task to a location.',
        },
        missionId: {
          type: 'string',
          description:
            'Mission ID to attach this task to. The task inherits the mission context and can read/write mission state.',
        },
        coordinationChannel: {
          type: 'string',
          description:
            "Project event channel shared by this feature's agents (lowercase letters, digits, dots, underscores or hyphens). " +
            'Omit to inherit your own; children and all later descendants inherit it, and their instructions explain how to ' +
            'publish findings and read or follow the channel. Publish a kickoff first: a channel cannot be followed before its first message.',
        },
      },
      required: ['description'],
      additionalProperties: false,
    },
  },
  // ─── Agent-initiated notifications ──────────────────────────────────────
  {
    name: 'request_human_input',
    description:
      "Alias of inbox_write method ask with blocking true: files one question in the person's inbox (its title is the first sentence of context) and notifies them. " +
      'Returns immediately; end your turn if you cannot continue, and you will be woken in this chat when they answer. Prefer inbox_write for a title, links or a non-blocking ask.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        context: {
          type: 'string',
          description:
            'Explain what you need from the human — be specific about the decision, question, or blocker.',
        },
        category: {
          type: 'string',
          description: 'Category of input needed.',
          enum: ['decision', 'clarification', 'approval', 'error_help'],
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of choices for the human to pick from (e.g., ["Option A", "Option B"]).',
        },
      },
      required: ['context'],
      additionalProperties: false,
    },
  },
];
