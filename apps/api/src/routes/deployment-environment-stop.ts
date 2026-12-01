/**
 * Stopping a deployment environment: tear down its containers on the linked node, detach its
 * provider volumes, and record the result. Split from `deployment-environment-lifecycle.ts`
 * (file size limit), which keeps the stop and start orchestration and the routes.
 *
 * Every stop failure message starts with `DEPLOYMENT_STOP_ERROR_PREFIX`, which the
 * Deployments page reads to tell a pause that didn't finish from a start that didn't.
 */
import { DEPLOYMENT_STOP_ERROR_PREFIX } from '@simple-agent-manager/shared';
import { and, eq, isNull, or } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import { createDeploymentProviderPort } from '../app-deployment-ports/providers';
import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { resolveCleanupConfig } from '../scheduled/node-cleanup/config';
import { buildDeploymentEnvironmentResponse } from '../services/deployment-environment-summary';
import { cleanupDeploymentNode } from '../services/deployment-node-cleanup';
import { detachEnvironmentVolumes, listEnvironmentVolumes } from '../services/deployment-volumes';
import { teardownDeploymentEnvironmentOnNode } from '../services/node-agent';
import {
  isNodeAgentVersionCompatible,
  normalizeAgentVersion,
} from '../services/node-agent-compatibility';
import { recordDeploymentEnvironmentLifecycleEventBestEffort } from '../services/project-lifecycle-events';

export type DeploymentDb = ReturnType<typeof drizzle<typeof schema>>;

export function lifecycleErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function markEnvironmentStopFailed(
  db: DeploymentDb,
  envId: string,
  observedErrorMessage: string,
  expectedNodeId: string | null
): Promise<void> {
  await db
    .update(schema.deploymentEnvironments)
    .set({
      status: 'error',
      observedStatus: 'failed',
      observedErrorMessage,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.deploymentEnvironments.id, envId),
        eq(schema.deploymentEnvironments.status, 'stopping'),
        expectedNodeId
          ? eq(schema.deploymentEnvironments.nodeId, expectedNodeId)
          : isNull(schema.deploymentEnvironments.nodeId)
      )
    );
}

/**
 * Old agents acquire their apply lock after fetching a release. Their teardown
 * acknowledgement cannot fence a delayed payload, so only strict VM absence
 * permits releasing its disks. Unknown builds take the same conservative path.
 */
export async function terminateUnfencedDeploymentNodeBeforeDetach(
  db: DeploymentDb,
  env: Env,
  userId: string,
  envId: string,
  nodeId: string | null
): Promise<{ nodeDeleted: true; warnings: string[]; providerInstanceId: string | null } | null> {
  if (!nodeId) return null;
  const [node] = await db
    .select({
      agentVersion: schema.nodes.agentVersion,
    })
    .from(schema.nodes)
    .where(and(eq(schema.nodes.id, nodeId), eq(schema.nodes.userId, userId)))
    .limit(1);
  if (!node) return null; // Existing live-teardown guard reports the missing link.
  if (
    normalizeAgentVersion(env.VM_AGENT_REQUIRED_VERSION) &&
    isNodeAgentVersionCompatible(node.agentVersion, env.VM_AGENT_REQUIRED_VERSION)
  )
    return null;

  const config = resolveCleanupConfig(env);
  const cleanup = await cleanupDeploymentNode(env, nodeId, userId, {
    retryAfterMs: config.failureBackoffMs,
    requestTimeoutMs: config.stoppedHandoffRequestTimeoutMs,
    requireProviderAbsence: true,
  });
  if (!cleanup.nodeDeleted) {
    const message =
      cleanup.warnings.join('; ') ||
      'This deployment agent cannot fence pending applies; the node must have no other active environments before its volumes can be safely released.';
    await markEnvironmentStopFailed(
      db,
      envId,
      `${DEPLOYMENT_STOP_ERROR_PREFIX}: ${message}`,
      nodeId
    );
    throw errors.conflict(message);
  }
  return {
    nodeDeleted: true,
    warnings: cleanup.warnings,
    providerInstanceId: cleanup.providerInstanceId ?? null,
  };
}

export async function teardownLinkedDeploymentNode(
  db: DeploymentDb,
  env: Env,
  userId: string,
  envId: string,
  nodeId: string | null,
  opts: { requireLiveTeardownBeforeDetach?: boolean } = {}
): Promise<{ providerInstanceId: string | null; nodeStatus: string | null; warnings: string[] }> {
  const warnings: string[] = [];
  if (!nodeId) {
    if (opts.requireLiveTeardownBeforeDetach) {
      warnings.push('No deployment node is linked; detaching stale provider volumes only.');
    }
    return { providerInstanceId: null, nodeStatus: null, warnings };
  }

  const nodeRows = await db
    .select({
      id: schema.nodes.id,
      status: schema.nodes.status,
      providerInstanceId: schema.nodes.providerInstanceId,
    })
    .from(schema.nodes)
    .where(and(eq(schema.nodes.id, nodeId), eq(schema.nodes.userId, userId)))
    .limit(1);
  const node = nodeRows[0];
  if (!node) {
    if (opts.requireLiveTeardownBeforeDetach) {
      await markEnvironmentStopFailed(
        db,
        envId,
        `${DEPLOYMENT_STOP_ERROR_PREFIX} because the linked deployment node record was not found; refusing to detach volumes without live teardown.`,
        nodeId
      );
      throw errors.conflict(
        'Cannot safely stop deployment environment: linked deployment node record was not found, so volumes were not detached.'
      );
    }
    warnings.push('Deployment node record was not found; skipped live container teardown.');
    return { providerInstanceId: null, nodeStatus: null, warnings };
  }

  if (node.status !== 'running') {
    if (opts.requireLiveTeardownBeforeDetach) {
      await markEnvironmentStopFailed(
        db,
        envId,
        `${DEPLOYMENT_STOP_ERROR_PREFIX} because the deployment node was ${node.status}; refusing to detach volumes without live teardown.`,
        nodeId
      );
      throw errors.conflict(
        `Cannot safely stop deployment environment: deployment node is ${node.status}, so volumes were not detached.`
      );
    }
    warnings.push(`Deployment node was ${node.status}; skipped live container teardown.`);
    return {
      providerInstanceId: node.providerInstanceId ?? null,
      nodeStatus: node.status,
      warnings,
    };
  }

  try {
    await teardownDeploymentEnvironmentOnNode(node.id, envId, env, userId);
    return {
      providerInstanceId: node.providerInstanceId ?? null,
      nodeStatus: node.status,
      warnings,
    };
  } catch (err) {
    const message = lifecycleErrorMessage(err);
    await markEnvironmentStopFailed(
      db,
      envId,
      `${DEPLOYMENT_STOP_ERROR_PREFIX} while tearing down the deployment node: ${message}`,
      nodeId
    );
    throw errors.conflict(`Could not stop deployment environment on node: ${message}`);
  }
}

export function collectAttachedServerIds(
  volumes: schema.DeploymentVolumeRow[],
  providerInstanceId: string | null
): string[] {
  const attachedServerIds = new Set<string>();
  for (const volume of volumes) {
    if (volume.attachedServerId) {
      attachedServerIds.add(volume.attachedServerId);
    }
  }
  if (providerInstanceId) {
    attachedServerIds.add(providerInstanceId);
  }
  return [...attachedServerIds];
}

export function hasAttachedVolumes(volumes: schema.DeploymentVolumeRow[]): boolean {
  return volumes.some((volume) => Boolean(volume.attachedServerId));
}

export async function detachVolumesForEnvironmentStop(
  db: DeploymentDb,
  env: Env,
  userId: string,
  envId: string,
  serverIds: string[],
  expectedNodeId: string | null
): Promise<number> {
  let volumesDetached = 0;
  for (const serverId of serverIds) {
    try {
      const detached = await detachEnvironmentVolumes(
        db,
        createDeploymentProviderPort(env),
        userId,
        envId,
        serverId
      );
      volumesDetached += detached.length;
    } catch (err) {
      const message = lifecycleErrorMessage(err);
      await markEnvironmentStopFailed(
        db,
        envId,
        `${DEPLOYMENT_STOP_ERROR_PREFIX} while detaching deployment volumes: ${message}`,
        expectedNodeId
      );
      throw errors.conflict(`Could not detach deployment volume(s): ${message}`);
    }
  }
  return volumesDetached;
}

export async function markEnvironmentStopped(
  db: DeploymentDb,
  envId: string,
  expectedNodeId: string | null
): Promise<void> {
  await db
    .update(schema.deploymentEnvironments)
    .set({
      status: 'stopped',
      nodeId: null,
      observedAppliedSeq: null,
      observedStatus: 'stopped',
      observedErrorMessage: null,
      observedServicesJson: '[]',
      observedDeployStatusJson: null,
      observedDiskTelemetryJson: null,
      observedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(schema.deploymentEnvironments.id, envId),
        or(
          eq(schema.deploymentEnvironments.status, 'stopping'),
          eq(schema.deploymentEnvironments.status, 'stopped')
        ),
        or(
          isNull(schema.deploymentEnvironments.nodeId),
          expectedNodeId ? eq(schema.deploymentEnvironments.nodeId, expectedNodeId) : undefined
        )
      )
    );
}

export async function requireDeploymentEnvironment(
  db: DeploymentDb,
  projectId: string,
  envId: string
): Promise<schema.DeploymentEnvironmentRow> {
  const rows = await db
    .select()
    .from(schema.deploymentEnvironments)
    .where(
      and(
        eq(schema.deploymentEnvironments.id, envId),
        eq(schema.deploymentEnvironments.projectId, projectId)
      )
    )
    .limit(1);

  const environment = rows[0];
  if (!environment) {
    throw errors.notFound('Deployment environment');
  }
  return environment;
}

export async function cleanupDeploymentNodeIfUnassigned(
  _db: DeploymentDb,
  env: Env,
  userId: string,
  nodeId: string | null
) {
  if (!nodeId) return { nodeDeleted: false, warnings: [] };
  const config = resolveCleanupConfig(env);
  return cleanupDeploymentNode(env, nodeId, userId, {
    retryAfterMs: config.failureBackoffMs,
    requestTimeoutMs: config.stoppedHandoffRequestTimeoutMs,
  });
}

export async function stopDeploymentEnvironment(params: {
  db: DeploymentDb;
  env: Env;
  userId: string;
  projectId: string;
  envId: string;
  executionCtx: Pick<ExecutionContext, 'waitUntil'>;
}) {
  const { db, env, userId, projectId, envId } = params;
  const environment = await requireDeploymentEnvironment(db, projectId, envId);
  if (environment.status === 'stopped' && !environment.nodeId) {
    return {
      environment: await buildDeploymentEnvironmentResponse(db, env, environment),
      lifecycle: {
        stopped: true,
        alreadyStopped: true,
        nodeId: environment.nodeId,
        nodeDeleted: false,
        volumesDetached: 0,
        warnings: [],
      },
    };
  }
  const config = resolveCleanupConfig(env);
  if (
    environment.status === 'starting' ||
    (environment.status === 'stopping' &&
      (!environment.updatedAt ||
        Date.parse(environment.updatedAt) > Date.now() - config.orphanGracePeriodMs))
  ) {
    throw errors.conflict(
      `Deployment environment is already ${environment.status}; wait for that lifecycle operation to finish.`
    );
  }

  const volumes = await listEnvironmentVolumes(db, envId);
  const attachedVolumes = hasAttachedVolumes(volumes);
  const previousStatus = environment.status;
  const previousNodeId = environment.nodeId;

  const stopClaim = await db
    .update(schema.deploymentEnvironments)
    .set({ status: 'stopping', updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(schema.deploymentEnvironments.id, envId),
        eq(schema.deploymentEnvironments.status, previousStatus),
        previousNodeId
          ? eq(schema.deploymentEnvironments.nodeId, previousNodeId)
          : isNull(schema.deploymentEnvironments.nodeId),
        environment.updatedAt
          ? eq(schema.deploymentEnvironments.updatedAt, environment.updatedAt)
          : isNull(schema.deploymentEnvironments.updatedAt)
      )
    )
    .run();
  if (stopClaim.meta.changes !== 1)
    throw errors.conflict('Deployment environment changed before stop could be claimed');

  const terminatedNode = attachedVolumes
    ? await terminateUnfencedDeploymentNodeBeforeDetach(db, env, userId, envId, previousNodeId)
    : null;
  const teardown = terminatedNode
    ? {
        providerInstanceId: terminatedNode.providerInstanceId,
        nodeStatus: 'deleted',
        warnings: terminatedNode.warnings,
      }
    : await teardownLinkedDeploymentNode(db, env, userId, envId, previousNodeId, {
        requireLiveTeardownBeforeDetach: attachedVolumes,
      });
  const volumesDetached = terminatedNode
    ? volumes.filter((volume) => volume.attachedServerId === terminatedNode.providerInstanceId)
        .length
    : await detachVolumesForEnvironmentStop(
        db,
        env,
        userId,
        envId,
        collectAttachedServerIds(volumes, teardown.providerInstanceId),
        previousNodeId
      );

  const nodeCleanup =
    terminatedNode ?? (await cleanupDeploymentNodeIfUnassigned(db, env, userId, previousNodeId));
  if (nodeCleanup.warnings.length > 0) {
    throw errors.conflict(nodeCleanup.warnings.join('; '));
  }
  await markEnvironmentStopped(db, envId, previousNodeId);
  const warnings = teardown.warnings;
  const updated = await requireDeploymentEnvironment(db, projectId, envId);
  log.info('deployment_environment.stopped', {
    projectId,
    envId,
    nodeId: previousNodeId,
    nodeStatus: teardown.nodeStatus,
    nodeDeleted: nodeCleanup.nodeDeleted,
    volumesDetached,
    warningCount: warnings.length,
  });

  params.executionCtx.waitUntil(
    recordDeploymentEnvironmentLifecycleEventBestEffort(env, {
      projectId,
      environmentId: envId,
      lifecycle: 'stopped',
      status: 'stopped',
      fromStatus: previousStatus,
      nodeId: previousNodeId,
      userId,
      source: 'deployment_environment.stop',
      occurredAt: Date.now(),
    })
  );

  return {
    environment: await buildDeploymentEnvironmentResponse(db, env, updated),
    lifecycle: {
      stopped: true,
      alreadyStopped: false,
      nodeId: previousNodeId,
      nodeDeleted: nodeCleanup.nodeDeleted,
      volumesDetached,
      warnings,
    },
  };
}
