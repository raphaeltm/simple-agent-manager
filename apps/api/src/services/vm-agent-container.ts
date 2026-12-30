import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import {
  type VmAgentContainer,
  type VmAgentContainerLaunchConfig,
  type VmAgentContainerLaunchSecrets,
  type VmAgentContainerRecoveryResult,
  type VmAgentContainerRequestGuard,
} from '../durable-objects/vm-agent-container';
import type { VmAgentContainerLifecycleInspection } from '../durable-objects/vm-agent-container-lifecycle';
import type { VmAgentContainerStartupSleepScope } from '../durable-objects/vm-agent-container-startup-sleep';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { DEFAULT_CF_CONTAINER_SLEEP_AFTER } from './cf-container-timeouts';
import { runCloudflareRuntimePhase } from './cloudflare-runtime-phase';
import { getNodeAgentBackgroundRequestTimeoutMs } from './node-agent';
import { withTimeout } from './sandbox';
import { resolveVmAgentContainerPort } from './vm-agent-container-port';

/**
 * Marks a request that SAM relayed to the vm-agent. The vm-agent never grants
 * peer-address (loopback) trust to a relayed request. Must match
 * `proxiedRequestHeader` in packages/vm-agent/internal/server/proxy_guard.go.
 */
export const SAM_PROXIED_REQUEST_HEADER = 'X-SAM-Proxied-Request';

export interface VmAgentContainerConfig {
  enabled: boolean;
  vmAgentPort: number;
  sleepAfter: string;
}

export function getVmAgentContainerConfig(env: Env): VmAgentContainerConfig {
  return {
    enabled: (env.CF_CONTAINER_ENABLED ?? env.SANDBOX_ENABLED) === 'true',
    vmAgentPort: resolveVmAgentContainerPort(env),
    sleepAfter:
      env.CF_CONTAINER_SLEEP_AFTER || env.SANDBOX_SLEEP_AFTER || DEFAULT_CF_CONTAINER_SLEEP_AFTER,
  };
}

/**
 * Whether this deployment can start Instant (Cloudflare Container) workspaces: the runtime
 * is on and the container binding exists. Instant needs no cloud account, so onboarding asks
 * for one only when this is false.
 */
export function isInstantRuntimeAvailable(env: Env): boolean {
  return getVmAgentContainerConfig(env).enabled && Boolean(env.VM_AGENT_CONTAINER);
}

export function requireVmAgentContainer(env: Env): void {
  const config = getVmAgentContainerConfig(env);
  if (!config.enabled) {
    throw errors.badRequest('Cloudflare Container workspace runtime is disabled.');
  }
  if (!env.VM_AGENT_CONTAINER) {
    throw errors.badRequest('VM_AGENT_CONTAINER binding is unavailable.');
  }
}

export function getVmAgentContainer(env: Env, nodeId: string): DurableObjectStub<VmAgentContainer> {
  requireVmAgentContainer(env);
  const binding = env.VM_AGENT_CONTAINER;
  if (!binding) {
    throw errors.badRequest('VM_AGENT_CONTAINER binding is unavailable.');
  }
  const id = binding.idFromName(nodeId.toLowerCase());
  return binding.get(id);
}

export async function launchVmAgentContainer(
  env: Env,
  nodeId: string,
  config: VmAgentContainerLaunchConfig,
  secrets: VmAgentContainerLaunchSecrets
): Promise<void> {
  const container = getVmAgentContainer(env, nodeId);
  await container.launch(config, secrets);
}

export async function fetchVmAgentContainer(
  env: Env,
  nodeId: string,
  request: Request,
  port?: number,
  sourceTaskGuard?: VmAgentContainerRequestGuard
): Promise<Response> {
  const container = getVmAgentContainer(env, nodeId);
  const isWebSocketUpgrade =
    request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
    request.headers.get('connection')?.toLowerCase().includes('upgrade');
  if (isWebSocketUpgrade) {
    if (sourceTaskGuard) {
      throw new Error('Guarded WebSocket container requests are unsupported');
    }
    return container.fetch(request);
  }
  if (sourceTaskGuard) {
    return container.proxyHttpGuarded(request, port, sourceTaskGuard);
  }
  return container.proxyHttp(request, port);
}

export async function fetchVmAgentContainerNoWake(
  env: Env,
  nodeId: string,
  request: Request,
  port?: number
): Promise<Response> {
  return getVmAgentContainer(env, nodeId).proxyHttpNoWake(request, port);
}

export async function resumeVmAgentContainer(
  env: Env,
  nodeId: string,
  agentSessionId: string
): Promise<VmAgentContainerRecoveryResult> {
  const container = getVmAgentContainer(env, nodeId);
  return container.resumeRuntime(agentSessionId);
}

export async function inspectVmAgentContainerLifecycle(
  env: Env,
  nodeId: string
): Promise<VmAgentContainerLifecycleInspection> {
  return getVmAgentContainer(env, nodeId).inspectLifecycle();
}

export async function markVmAgentContainerRequestInterrupted(
  env: Env,
  nodeId: string,
  input: { method: string; errorName: string }
): Promise<VmAgentContainerRecoveryResult> {
  const container = getVmAgentContainer(env, nodeId);
  return container.markRequestInterrupted(input);
}

export async function destroyVmAgentContainer(env: Env, nodeId: string): Promise<void> {
  const container = getVmAgentContainer(env, nodeId);
  await container.destroyForUser();
}

export async function stopVmAgentContainer(env: Env, nodeId: string): Promise<void> {
  const container = getVmAgentContainer(env, nodeId);
  await container.stopForUser();
}

export async function sleepVmAgentContainer(
  env: Env,
  nodeId: string,
  options?: { startupScope?: VmAgentContainerStartupSleepScope; requestTimeoutMs?: number }
): Promise<void> {
  const container = getVmAgentContainer(env, nodeId);
  if (!options?.startupScope) {
    await withTimeout(
      container.sleepForUser(),
      options?.requestTimeoutMs ?? getNodeAgentBackgroundRequestTimeoutMs(env),
      'Container sleep stop timed out; release is unconfirmed'
    );
    return;
  }
  const timeoutMs = options.requestTimeoutMs ?? getNodeAgentBackgroundRequestTimeoutMs(env);
  // A deadline ends this caller's wait; the DO retains its stop fence until release is known.
  await withTimeout(
    container.sleepForUser({ scope: options.startupScope, deadlineAt: Date.now() + timeoutMs }),
    timeoutMs,
    'Startup container sleep stop timed out; release is unconfirmed'
  );
}

async function cfContainerNodeStatus(env: Env, nodeId: string): Promise<string | null> {
  if (!env.DATABASE || typeof env.DATABASE.prepare !== 'function') {
    return null;
  }
  const db = drizzle(env.DATABASE, { schema });
  const node = await db
    .select({ runtime: schema.nodes.runtime, status: schema.nodes.status })
    .from(schema.nodes)
    .where(eq(schema.nodes.id, nodeId))
    .get();
  return node?.runtime === 'cf-container' ? node.status : null;
}

export async function markVmAgentContainerActiveWorkStarted(
  env: Env,
  nodeId: string,
  input: { workspaceId: string; agentSessionId: string; reason: string }
): Promise<void> {
  if ((await cfContainerNodeStatus(env, nodeId)) === null) {
    return;
  }
  const container = getVmAgentContainer(env, nodeId);
  await container.markActiveWorkStarted(input);
}

export async function markVmAgentContainerActiveWorkEnded(
  env: Env,
  nodeId: string,
  reason: string
): Promise<void> {
  const status = await cfContainerNodeStatus(env, nodeId);
  // Ending the container ended its work. A call would only load the object of the ended chat again,
  // and Cloudflare gives a loaded object a machine.
  if (status === null || status === 'stopped' || status === 'deleted') {
    return;
  }
  const container = getVmAgentContainer(env, nodeId);
  await container.markActiveWorkEnded(reason);
}

export async function markVmAgentContainerActiveWorkEndedBestEffort(
  env: Env,
  nodeId: string | null | undefined,
  reason: string
): Promise<void> {
  if (!nodeId) {
    return;
  }
  await markVmAgentContainerActiveWorkEnded(env, nodeId, reason).catch((err) => {
    log.warn('vm_agent_container_active_work_end_failed', {
      nodeId,
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

export async function runContainerPhase<T>(
  phase: string,
  detail: { nodeId?: string; workspaceId?: string; containerId?: string },
  fn: () => Promise<T>
): Promise<T> {
  return runCloudflareRuntimePhase(
    {
      start: 'vm_agent_container_phase_start',
      success: 'vm_agent_container_phase_success',
      error: 'vm_agent_container_phase_error',
    },
    phase,
    detail,
    fn
  );
}
