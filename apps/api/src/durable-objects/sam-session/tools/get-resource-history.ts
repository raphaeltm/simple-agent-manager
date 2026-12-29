/**
 * SAM get_resource_history tool — inspect workspace resource summaries and lazy chunk detail.
 */
import { readResourceHistory } from '@simple-agent-manager/operations';

import type { Env } from '../../../env';
import { operationDeps } from '../../../operation-ports';
import { getNetworkAudit } from '../../../services/network-audit';
import type { AnthropicToolDef, ToolContext } from '../types';
import { resolveProjectWithOwnership } from './helpers';

export const getResourceHistoryDef: AnthropicToolDef = {
  name: 'get_resource_history',
  description:
    'Inspect bounded workspace resource history for a project session, task, or workspace. ' +
    'Returns a cheap summary with server-resolved agentProfileId, skillId, and agentType plus a chunk index by default. Pass chunkId to load bounded downsampled samples and tool-span correlation for one chunk. ' +
    'Working-set memory is the sizing figure; total memory includes reclaimable file cache. ' +
    'Network bytes cover measured workspace intervals across all processes. Missing means unmeasured. ' +
    'Tool spans include the ACP kind and metadata-provided tool name when available. They are correlation windows, not causal per-process attribution, and stored payloads omit titles, prompts, commands, tool args/output, file paths, env, and secrets.',
  input_schema: {
    type: 'object',
    properties: {
      projectId: {
        type: 'string',
        description: 'The project ID that owns the resource history.',
      },
      networkAuditFilter: {
        type: 'string',
        description:
          'With projectNetworkAudit, search for a host substring, preview country or port before the result limit.',
      },
      projectNetworkAudit: {
        type: 'boolean',
        description:
          'True returns project-wide HTTPS destinations observed by the workspace proxy instead of resource history. Coverage is partial.',
      },
      sessionId: {
        type: 'string',
        description: 'Optional session scope.',
      },
      taskId: {
        type: 'string',
        description: 'Optional task scope.',
      },
      workspaceId: {
        type: 'string',
        description: 'Optional workspace scope.',
      },
      chunkId: {
        type: 'string',
        description: 'Optional resource chunk ID to load detail for.',
      },
    },
    required: ['projectId'],
  },
};

function trimOptional(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function getResourceHistory(
  input: {
    projectId: string;
    projectNetworkAudit?: boolean;
    networkAuditFilter?: string;
    sessionId?: string;
    taskId?: string;
    workspaceId?: string;
    chunkId?: string;
  },
  ctx: ToolContext
): Promise<unknown> {
  const projectId = input.projectId?.trim();
  if (!projectId) {
    return { error: 'projectId is required.' };
  }
  const sessionId = trimOptional(input.sessionId);
  const taskId = trimOptional(input.taskId);
  const workspaceId = trimOptional(input.workspaceId);
  if (input.projectNetworkAudit !== true && !sessionId && !taskId && !workspaceId) {
    return { error: 'Provide sessionId, taskId, or workspaceId.' };
  }

  const env = ctx.env as unknown as Env;
  const project = await resolveProjectWithOwnership(projectId, ctx);
  if (!project) {
    return { error: 'Project not found or not owned by you.' };
  }
  if (input.projectNetworkAudit === true)
    return getNetworkAudit(env, project.id, input.networkAuditFilter);

  return readResourceHistory(operationDeps(env), {
    projectId: project.id,
    sessionId,
    taskId,
    workspaceId,
    chunkId: trimOptional(input.chunkId),
  });
}
