import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { errors } from '../../middleware/error';
import { signNodeCallbackToken } from '../jwt';
import {
  getNodeAgentBackgroundRequestTimeoutMs,
  NodeAgentHttpError,
  nodeAgentRequest,
} from '../node-agent';
import type { OperationsAccessContext } from '../operations-access';
import type { ActionExecutionResult } from './executors';
import type { NodeTarget } from './targets';

/** Deliver identity to the existing host, using its independent management channel.
 * This deliberately preserves the bound generation: it neither starts a new runtime
 * nor exposes a node credential to a workspace. Only a later heartbeat proves health.
 * The common Operations service owns approval consumption and auditing.
 */
export async function repairNodeCallbacks(
  env: Env,
  grant: OperationsAccessContext,
  target: NodeTarget
): Promise<ActionExecutionResult> {
  const { node } = target;
  if (node.runtime !== 'vm' || node.nodeClass !== 'managed') {
    return { status: 'unsupported', message: 'Callback repair requires a managed VM agent' };
  }
  if (node.status !== 'running')
    return {
      status: 'unsupported',
      message: 'Only a running node can have its callback credential repaired',
    };
  const db = drizzle(env.DATABASE, { schema });
  const assertSameRuntime = async () => {
    const current = await db.select().from(schema.nodes).where(eq(schema.nodes.id, node.id)).get();
    if (
      !current ||
      current.status !== 'running' ||
      current.runtime !== 'vm' ||
      current.nodeClass !== 'managed' ||
      current.userId !== node.userId ||
      current.providerInstanceId !== node.providerInstanceId ||
      current.runtimeIncarnationId !== node.runtimeIncarnationId ||
      current.callbackGeneration !== node.callbackGeneration
    ) {
      throw errors.conflict('Node identity changed before callback repair; request it again');
    }
  };
  try {
    await assertSameRuntime();
    const callbackToken = await signNodeCallbackToken(node.id, env, {
      callbackGeneration: node.callbackGeneration,
    });
    await nodeAgentRequest(node.id, env, '/admin/repair-callbacks', {
      method: 'POST',
      userId: grant.userId,
      body: JSON.stringify({ callbackToken }),
      headers: { 'Content-Type': 'application/json' },
      requestTimeoutMs: getNodeAgentBackgroundRequestTimeoutMs(env),
      beforeExternalMutation: assertSameRuntime,
    });
    return {
      status: 'accepted',
      message: 'Callback credential delivered; awaiting a fresh node heartbeat',
    };
  } catch (error) {
    // Old binaries have no route. Never return an agent response body or error
    // that could echo the delivered credential into an approval/audit record.
    if (error instanceof NodeAgentHttpError && error.statusCode === 404)
      return {
        status: 'unsupported',
        message: 'This agent needs an operator upgrade before callback repair is available',
      };
    if (error instanceof NodeAgentHttpError && error.statusCode === 409)
      return {
        status: 'unsupported',
        message:
          'Agent refused callback repair; check its configured credential file and runtime generation',
      };
    return {
      status: 'failed',
      message:
        'Could not deliver the node callback credential; verify reachability and request repair again',
    };
  }
}
