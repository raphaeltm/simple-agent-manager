/**
 * Restart VM agent (`restart_vm_agent`), refused whenever the restart could leave the server
 * unable to report.
 *
 * A restarted agent reloads its node callback credential from `CALLBACK_TOKEN_FILE`. If that
 * saved credential is missing, invalid, from a retired generation, or about to expire, the new
 * agent cannot report to SAM, and the server goes silent with no way back except a repair or a
 * replacement. The condition is "the saved credential would not let the restarted agent report",
 * and only the agent can read that file, so the agent decides it under the same lock its renewals
 * and repairs take (`packages/vm-agent/internal/server/self_restart.go:handleRestartAgent`). SAM
 * sends what it holds: the callback generation on the node row, and the margin
 * (`operations.restartCredentialMinValidMinutes`).
 *
 * An agent that cannot make that check (every build before it, which advertises no
 * `callbackCredential.restartCheck`) is refused, as is a server SAM cannot reach to ask. That
 * refuses some restarts that would have been safe (an old build with a fresh credential): a
 * deliberate cost, because SAM cannot tell those apart from the unsafe ones. There is no
 * override.
 */
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log, serializeError } from '../../lib/logger';
import { maybeJsonRecord } from '../../lib/runtime-validation';
import { AppError, errors } from '../../middleware/error';
import { resolveFleetOpsSettings } from '../fleet-ops/settings';
import { getNodeAgentRequestTimeoutMs, NodeAgentHttpError, nodeAgentRequest } from '../node-agent';
import type { OperationsAccessContext } from '../operations-access';
import type { ActionExecutionResult } from './executors';
import type { NodeTarget } from './targets';

const REPAIR_FIRST =
  'Request repair_node_callbacks first: it saves a fresh credential on the server without restarting anything. Then ask for the restart again.';

/** Why SAM refused, recorded as `detail.reason` on the approval and in the audit. */
export const RESTART_REFUSAL_REASONS = [
  'agent_unreachable',
  'restart_check_unsupported',
  'saved_credential_unavailable',
  'saved_credential_invalid',
  'saved_credential_generation_mismatch',
  'saved_credential_expiring',
] as const;
export type RestartRefusalReason = (typeof RESTART_REFUSAL_REASONS)[number];

/** The reasons the agent itself returns with a 409 (`restart_credential_check.go`). */
const AGENT_REFUSAL_REASONS: ReadonlySet<string> = new Set<RestartRefusalReason>([
  'saved_credential_unavailable',
  'saved_credential_invalid',
  'saved_credential_generation_mismatch',
  'saved_credential_expiring',
]);

function refusalMessage(reason: RestartRefusalReason, minValidMinutes: number): string {
  const lead = 'SAM did not restart the agent: after a restart this server could not report to SAM';
  switch (reason) {
    case 'agent_unreachable':
      return 'SAM did not restart the agent because it could not get an answer from it to check that the server would report again afterwards. Restarting it blind could leave the server silent. Check that the server is up and reachable, then ask again.';
    case 'restart_check_unsupported':
      return 'SAM did not restart the agent: this server runs an agent build that cannot check its saved credential before a restart, so a restart could leave the server unable to report. Leave it running if it is reporting. If it has stopped reporting, request repair_node_callbacks, which saves a fresh credential without restarting anything; if this build cannot take that either, replace the server.';
    case 'saved_credential_unavailable':
      return `${lead}, because it has no saved credential it could load. ${REPAIR_FIRST}`;
    case 'saved_credential_invalid':
      return `${lead}, because its saved credential is not valid for this node. ${REPAIR_FIRST}`;
    case 'saved_credential_generation_mismatch':
      return `${lead}, because its saved credential belongs to an earlier generation of this node. ${REPAIR_FIRST}`;
    case 'saved_credential_expiring':
      return `${lead}, because its saved credential expires within ${minValidMinutes} minutes. ${REPAIR_FIRST}`;
  }
}

function refuse(reason: RestartRefusalReason, minValidMinutes: number): ActionExecutionResult {
  return {
    status: 'unsupported',
    message: refusalMessage(reason, minValidMinutes),
    detail: { reason },
  };
}

/** True only when the agent advertises the saved-credential check (`node_callback_metadata.go`). */
function advertisesRestartCheck(systemInfo: unknown): boolean {
  const credential = maybeJsonRecord(maybeJsonRecord(systemInfo)?.callbackCredential);
  return credential?.restartCheck === true;
}

/** The agent's refusal reason, read against the allowlist. The body is never echoed. */
function agentRefusalReason(error: NodeAgentHttpError): RestartRefusalReason | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.responseBody);
  } catch {
    return null;
  }
  const reason = maybeJsonRecord(parsed)?.reason;
  return typeof reason === 'string' && AGENT_REFUSAL_REASONS.has(reason)
    ? (reason as RestartRefusalReason)
    : null;
}

export async function restartVmAgent(
  env: Env,
  grant: OperationsAccessContext,
  target: NodeTarget
): Promise<ActionExecutionResult> {
  const { node } = target;
  if (node.runtime !== 'vm') {
    return {
      status: 'unsupported',
      message: `Node runtime ${node.runtime} has no restartable VM agent`,
    };
  }
  if (node.status !== 'running') {
    return { status: 'unsupported', message: `Node is ${node.status}, not running` };
  }
  const { restartCredentialMinValidMinutes: minValidMinutes } = await resolveFleetOpsSettings(env);
  // An operator is waiting on this answer, so it uses the interactive timeout: the short
  // background one would refuse a healthy but slow server as unreachable.
  const requestTimeoutMs = getNodeAgentRequestTimeoutMs(env);

  // Signed for the gated operator, as the Operations node reach-in tools are; the agent checks
  // the token's node binding (node-scoped, no workspace claim).
  let systemInfo: unknown;
  try {
    systemInfo = await nodeAgentRequest(node.id, env, '/system-info', {
      method: 'GET',
      userId: grant.userId,
      requestTimeoutMs,
    });
  } catch (error) {
    log.warn('operations.restart_vm_agent.system_info_failed', {
      nodeId: node.id,
      ...serializeError(error),
    });
    return refuse('agent_unreachable', minValidMinutes);
  }
  if (!advertisesRestartCheck(systemInfo)) {
    return refuse('restart_check_unsupported', minValidMinutes);
  }

  // The generation the agent compares against is the one on this row. Re-read it just before
  // the request goes out, so a generation that changed since the target was resolved cannot be
  // checked against a stale value.
  const db = drizzle(env.DATABASE, { schema });
  const assertSameRuntime = async () => {
    const current = await db.select().from(schema.nodes).where(eq(schema.nodes.id, node.id)).get();
    if (
      current?.status !== 'running' ||
      current.runtime !== 'vm' ||
      current.userId !== node.userId ||
      current.providerInstanceId !== node.providerInstanceId ||
      current.runtimeIncarnationId !== node.runtimeIncarnationId ||
      current.callbackGeneration !== node.callbackGeneration
    ) {
      throw errors.conflict('Node identity changed before the restart; request it again');
    }
  };

  try {
    const response = await nodeAgentRequest(node.id, env, '/admin/restart-agent', {
      method: 'POST',
      userId: grant.userId,
      body: JSON.stringify({
        savedCallbackCredential: {
          minValidSeconds: minValidMinutes * 60,
          callbackGeneration: node.callbackGeneration ?? null,
        },
      }),
      headers: { 'Content-Type': 'application/json' },
      requestTimeoutMs,
      beforeExternalMutation: assertSameRuntime,
    });
    const alreadyRequested = maybeJsonRecord(response)?.alreadyRequested === true;
    return {
      status: 'accepted',
      message:
        'VM agent restart accepted after the server confirmed its saved credential is valid; systemd starts a fresh agent',
      detail: { alreadyRequested },
    };
  } catch (error) {
    // Our own identity re-check: the caller records it as a conflict.
    if (error instanceof AppError) throw error;
    if (!(error instanceof NodeAgentHttpError)) {
      // A transport failure or an unreadable reply. Fixed text: nothing the node sent is
      // quoted into the approval record.
      log.warn('operations.restart_vm_agent.request_failed', {
        nodeId: node.id,
        ...serializeError(error),
      });
      return {
        status: 'failed',
        message:
          'SAM could not get a clear answer to the restart request; the agent may or may not restart. Check its next heartbeat before asking again.',
      };
    }
    if (error.statusCode === 409) {
      const reason = agentRefusalReason(error);
      if (reason) return refuse(reason, minValidMinutes);
      return {
        status: 'unsupported',
        message: 'The node agent refused a restart (standalone mode)',
      };
    }
    // Rollout compatibility (rule 54): an agent built before the endpoint answers 404.
    if (error.statusCode === 404) {
      return {
        status: 'unsupported',
        message: 'This node runs a VM agent without restart support',
      };
    }
    if (error.statusCode === 400) {
      return {
        status: 'failed',
        message: 'The node agent rejected the restart check SAM sent; it did not restart',
      };
    }
    return {
      status: 'failed',
      message: `The node agent answered the restart request with HTTP ${error.statusCode}; it did not confirm a restart`,
    };
  }
}
