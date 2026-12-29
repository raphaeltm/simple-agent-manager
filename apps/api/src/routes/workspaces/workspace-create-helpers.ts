import { type CredentialSource } from '@simple-agent-manager/shared';
import { and, count, eq, inArray, ne } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { errors } from '../../middleware/error';
import { startComputeTracking } from '../../services/compute-usage';
import { isNodeAgentVersionCompatible } from '../../services/node-agent-compatibility';
import {
  describeNodeDockerModeRefusal,
  nodeDockerModeRefusal,
} from '../../services/node-docker-mode';
import * as projectDataService from '../../services/project-data';

export function optionalPositiveInteger(
  value: number | undefined,
  field: string
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) {
    throw errors.badRequest(`${field} must be a positive integer`);
  }
  return value;
}

export function optionalTrimmedString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function normalizeCredentialSource(
  value: string | null | undefined
): CredentialSource | null {
  return value === 'user' || value === 'project' || value === 'platform' || value === 'self-hosted'
    ? value
    : null;
}

export async function startComputeTrackingForNode(
  db: Parameters<typeof startComputeTracking>[0],
  input: {
    userId: string;
    workspaceId: string;
    nodeId: string;
    vmSize: string;
    idempotencyKey?: string;
    propagateFailure?: boolean;
  }
): Promise<void> {
  try {
    const [nodeRow] = await db
      .select({
        cloudProvider: schema.nodes.cloudProvider,
        credentialSource: schema.nodes.credentialSource,
        providerInstanceType: schema.nodes.providerInstanceType,
        providerInstanceVcpuCount: schema.nodes.providerInstanceVcpuCount,
        providerInstanceMemoryMb: schema.nodes.providerInstanceMemoryMb,
        providerInstanceDiskGb: schema.nodes.providerInstanceDiskGb,
        providerInstanceBootDiskSizeGb: schema.nodes.providerInstanceBootDiskSizeGb,
        providerInstanceImage: schema.nodes.providerInstanceImage,
        providerInstanceArchitecture: schema.nodes.providerInstanceArchitecture,
        observedProviderInstanceType: schema.nodes.observedProviderInstanceType,
        observedProviderInstanceVcpuCount: schema.nodes.observedProviderInstanceVcpuCount,
        observedProviderInstanceMemoryMb: schema.nodes.observedProviderInstanceMemoryMb,
        observedProviderInstanceDiskGb: schema.nodes.observedProviderInstanceDiskGb,
        observedHardwareJson: schema.nodes.observedHardwareJson,
        observedHardwareSource: schema.nodes.observedHardwareSource,
        providerInstancePriceDisplay: schema.nodes.providerInstancePriceDisplay,
        providerInstancePriceCurrency: schema.nodes.providerInstancePriceCurrency,
        providerInstancePriceMonthlyCents: schema.nodes.providerInstancePriceMonthlyCents,
        providerInstancePriceHourlyMicros: schema.nodes.providerInstancePriceHourlyMicros,
      })
      .from(schema.nodes)
      .where(eq(schema.nodes.id, input.nodeId))
      .limit(1);

    await startComputeTracking(db, {
      idempotencyKey: input.idempotencyKey,
      userId: input.userId,
      workspaceId: input.workspaceId,
      nodeId: input.nodeId,
      vmSize: input.vmSize,
      cloudProvider: nodeRow?.cloudProvider,
      providerInstanceType: nodeRow?.providerInstanceType,
      providerInstanceVcpuCount: nodeRow?.providerInstanceVcpuCount,
      providerInstanceMemoryMb: nodeRow?.providerInstanceMemoryMb,
      providerInstanceDiskGb: nodeRow?.providerInstanceDiskGb,
      providerInstanceBootDiskSizeGb: nodeRow?.providerInstanceBootDiskSizeGb,
      providerInstanceImage: nodeRow?.providerInstanceImage,
      providerInstanceArchitecture: nodeRow?.providerInstanceArchitecture,
      observedProviderInstanceType: nodeRow?.observedProviderInstanceType,
      observedProviderInstanceVcpuCount: nodeRow?.observedProviderInstanceVcpuCount,
      observedProviderInstanceMemoryMb: nodeRow?.observedProviderInstanceMemoryMb,
      observedProviderInstanceDiskGb: nodeRow?.observedProviderInstanceDiskGb,
      observedHardwareJson: nodeRow?.observedHardwareJson,
      observedHardwareSource: nodeRow?.observedHardwareSource,
      providerInstancePriceDisplay: nodeRow?.providerInstancePriceDisplay,
      providerInstancePriceCurrency: nodeRow?.providerInstancePriceCurrency,
      providerInstancePriceMonthlyCents: nodeRow?.providerInstancePriceMonthlyCents,
      providerInstancePriceHourlyMicros: nodeRow?.providerInstancePriceHourlyMicros,
      credentialSource: (nodeRow?.credentialSource as CredentialSource) ?? 'user',
    });
  } catch (err) {
    if (input.propagateFailure) throw err;
    log.error('workspace.compute_tracking_start_failed', {
      workspaceId: input.workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** What a manual workspace request asked for, which a selected node must match. */
export interface SelectedNodeRequest {
  provider?: string;
  vmLocation?: string;
  providerInstanceType?: string;
  providerInstanceBootDiskSizeGb?: number;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
}

/**
 * Refuses a node the caller selected for a new workspace that cannot take one: not running,
 * not a workspace VM, a stale agent build, a Docker mode it has not confirmed, or hardware that
 * differs from what the request asked for. Manual creation bypasses the scheduler's placement
 * gates, so each of them is repeated here.
 */
export function assertSelectedNodeEligible(
  node: typeof schema.nodes.$inferSelect,
  requiredAgentVersion: string | undefined,
  requested: SelectedNodeRequest
): void {
  if (node.status !== 'running' || node.healthStatus === 'unhealthy') {
    throw errors.badRequest('Selected node is not ready for workspace creation');
  }
  if (
    node.runtime !== 'vm' ||
    node.nodeRole !== 'workspace' ||
    (node.workloadRole ?? 'workspace') !== 'workspace'
  ) {
    throw errors.badRequest('Selected node is not eligible for workspace creation');
  }
  if (!isNodeAgentVersionCompatible(node.agentVersion, requiredAgentVersion)) {
    throw errors.badRequest('Selected node is running an incompatible VM agent build');
  }
  const dockerModeRefusal = nodeDockerModeRefusal(node);
  if (dockerModeRefusal) {
    throw errors.badRequest(describeNodeDockerModeRefusal(dockerModeRefusal));
  }
  assertSelectedNodeMatchesRequest(node, requested);
}

/** Refuses a selected node whose hardware differs from what the request named. */
function assertSelectedNodeMatchesRequest(
  node: typeof schema.nodes.$inferSelect,
  requested: SelectedNodeRequest
): void {
  if (requested.provider && node.cloudProvider !== requested.provider) {
    throw errors.badRequest('Selected node does not match the requested provider');
  }
  if (requested.vmLocation && node.vmLocation !== requested.vmLocation) {
    throw errors.badRequest('Selected node does not match the requested VM location');
  }
  if (
    requested.providerInstanceType &&
    node.providerInstanceType !== requested.providerInstanceType
  ) {
    throw errors.badRequest('Selected node does not match the requested native offering');
  }
  if (
    requested.providerInstanceBootDiskSizeGb !== undefined &&
    node.providerInstanceBootDiskSizeGb !== requested.providerInstanceBootDiskSizeGb
  ) {
    throw errors.badRequest('Selected node does not match the requested boot disk size');
  }
  if (
    requested.providerInstanceImage &&
    node.providerInstanceImage !== requested.providerInstanceImage
  ) {
    throw errors.badRequest('Selected node does not match the requested image');
  }
  if (
    requested.providerInstanceArchitecture &&
    node.providerInstanceArchitecture !== requested.providerInstanceArchitecture
  ) {
    throw errors.badRequest('Selected node does not match the requested architecture');
  }
}

// Git branch names allow alphanumerics, hyphens, underscores, slashes and dots. Anything else is
// refused, so no shell metacharacter reaches a clone (INJ-VULN-02 in the Shannon assessment).
const SAFE_BRANCH_PATTERN = /^[a-zA-Z0-9._\-/]+$/;

export function assertSafeBranchName(branch: string): string {
  if (!SAFE_BRANCH_PATTERN.test(branch)) {
    throw errors.badRequest(
      'branch contains invalid characters. Only alphanumeric, hyphens, underscores, slashes, and dots are allowed.'
    );
  }
  return branch;
}

/**
 * The user's rented workspace machines that count toward the node limit: active ones only, and
 * never their own machines, which have a limit of their own. A COUNT, not a fetch of every id.
 */
export async function countActiveRentedWorkspaceNodes(
  db: ReturnType<typeof drizzle<typeof schema>>,
  userId: string
): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(schema.nodes)
    .where(
      and(
        eq(schema.nodes.userId, userId),
        inArray(schema.nodes.status, ['running', 'creating', 'recovery']),
        eq(schema.nodes.nodeRole, 'workspace'),
        ne(schema.nodes.nodeClass, 'user-owned')
      )
    );
  return row?.count ?? 0;
}

/**
 * The user's active workspaces on one node. Telemetry only: there is no count limit, the
 * declared-resource reservation decides capacity.
 */
export async function countActiveWorkspacesOnNode(
  db: ReturnType<typeof drizzle<typeof schema>>,
  userId: string,
  nodeId: string
): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.userId, userId),
        eq(schema.workspaces.nodeId, nodeId),
        inArray(schema.workspaces.status, ['running', 'creating', 'recovery'])
      )
    );
  return row?.count ?? 0;
}

/** Refuses a new machine on the platform's credential once the user's monthly quota is spent. */
export async function assertPlatformComputeQuota(
  env: Env,
  db: ReturnType<typeof drizzle<typeof schema>>,
  userId: string,
  quotaCredentialSource: string | null | undefined
): Promise<void> {
  if (quotaCredentialSource !== 'platform' || env.COMPUTE_QUOTA_ENFORCEMENT_ENABLED === 'false') {
    return;
  }
  const { checkQuotaForUser } = await import('../../services/compute-quotas');
  const quotaCheck = await checkQuotaForUser(db, userId);
  if (!quotaCheck.allowed) {
    throw errors.forbidden(
      `Monthly compute quota exceeded. You've used ${quotaCheck.used} of ${quotaCheck.limit} vCPU-hours this month. ` +
        'Add your own cloud provider credentials in Settings or contact your admin to increase your quota.'
    );
  }
}

/**
 * Creates the workspace's chat session in ProjectData and links it to the workspace and its
 * conversation task. Best effort: a failure here does not block the workspace, and returns null.
 */
export async function linkWorkspaceChatSession(
  env: Env,
  db: ReturnType<typeof drizzle<typeof schema>>,
  input: {
    projectId: string;
    workspaceId: string;
    workspaceName: string;
    chatTaskId: string;
    userId: string;
    now: string;
  }
): Promise<string | null> {
  const { projectId, workspaceId, workspaceName, chatTaskId, userId, now } = input;
  try {
    const chatSessionId = await projectDataService.createSession(
      env,
      projectId,
      workspaceId,
      workspaceName,
      chatTaskId,
      userId
    );
    await db
      .update(schema.workspaces)
      .set({ chatSessionId, updatedAt: now })
      .where(eq(schema.workspaces.id, workspaceId));
    await db
      .update(schema.tasks)
      .set({
        chatSessionId,
        status: 'in_progress',
        executionStep: 'workspace_ready',
        updatedAt: now,
      })
      .where(eq(schema.tasks.id, chatTaskId));
    return chatSessionId;
  } catch (err) {
    log.error('workspace.chat_session_create_failed', {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
