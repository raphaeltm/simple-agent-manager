import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../../db/schema';
import type { Env } from '../../../env';
import { requireProjectCapability } from '../../../middleware/project-auth';
import { listDispatchAccounts } from '../../../services/dispatch-accounts';
import type { AnthropicToolDef, ToolContext } from '../types';

export const listDispatchAccountsDef: AnthropicToolDef = {
  name: 'list_dispatch_accounts',
  description:
    "List the launching user's own account choices, recorded usage, profile attachments and visible profiles. Pass an opaque account id as dispatch_task.agentConfigurationId. Never returns tokens or credential references.",
  input_schema: {
    type: 'object',
    properties: { projectId: { type: 'string' }, agentType: { type: 'string' } },
    required: ['projectId'],
  },
};

export async function listAccounts(input: Record<string, unknown>, ctx: ToolContext) {
  if (typeof input.projectId !== 'string' || !input.projectId.trim())
    return { error: 'projectId is required' };
  if (input.agentType !== undefined && typeof input.agentType !== 'string')
    return { error: 'agentType must be a string' };
  const env = ctx.env as unknown as Env;
  const projectId = input.projectId.trim();
  await requireProjectCapability(
    drizzle(env.DATABASE, { schema }),
    projectId,
    ctx.userId,
    'task:read'
  );
  return listDispatchAccounts(env, {
    userId: ctx.userId,
    projectId,
    agentType: typeof input.agentType === 'string' ? input.agentType : undefined,
  });
}
