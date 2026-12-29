import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { AppError } from '../../middleware/error';
import { requireProjectCapability } from '../../middleware/project-auth';
import { listDispatchAccounts } from '../../services/dispatch-accounts';
import { INVALID_PARAMS, jsonRpcError, type McpTokenData, prettyJsonTextResult } from './_helpers';

export async function handleListDispatchAccounts(
  requestId: string | number | null,
  params: Record<string, unknown>,
  token: McpTokenData,
  env: Env
) {
  try {
    await requireProjectCapability(
      drizzle(env.DATABASE, { schema }),
      token.projectId,
      token.userId,
      'task:read'
    );
    if (params.agentType !== undefined && typeof params.agentType !== 'string')
      return jsonRpcError(requestId, INVALID_PARAMS, 'agentType must be a string');
    return prettyJsonTextResult(
      requestId,
      await listDispatchAccounts(env, {
        userId: token.userId,
        projectId: token.projectId,
        agentType: typeof params.agentType === 'string' ? params.agentType : undefined,
      })
    );
  } catch (error) {
    if (error instanceof AppError) return jsonRpcError(requestId, INVALID_PARAMS, error.message);
    throw error;
  }
}
