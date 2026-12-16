import { type NativeVMConfig } from '@simple-agent-manager/providers';
import {
  type CapacityPlacementSnapshot,
  type CredentialSource,
} from '@simple-agent-manager/shared';
import { AppError } from '@simple-agent-manager/worker-core';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { ulid } from '../lib/ulid';
import { capacityPlacementSnapshotDbValues } from './capacity-placement-snapshot';

export {
  assertNodeAllocationPlanCurrent,
  assertPinnedNodeAllocationPlanCurrent,
  type NodeAllocationPlanRole,
} from './node-allocation-validation';
export {
  type DeploymentProvisionContext,
  provisionNode,
  type ProvisionNodeOptions,
  type ProvisionTaskContext,
  resolveHetznerBaseImageOverride,
} from './node-provisioning';
export type { DeleteNodeResourcesResult } from './node-resource-deletion';
export { deleteNodeResources } from './node-resource-deletion';
export { retireDeletedDeploymentNodeRecord, stopNodeResources } from './node-resource-lifecycle';
export type { StrictNodeDeletionResult } from './strict-node-deletion';
export { deleteNodeResourcesStrict } from './strict-node-deletion';

export interface CreateNodeInput {
  userId: string;
  /** Historical task-created provenance, stamped at insert; never active ownership. */
  taskProvisioned?: boolean;
  credentialAttributionUserId?: string | null;
  credentialAttributionProjectId?: string | null;
  credentialAttributionSource?: CredentialSource | null;
  name: string;
  vmSize: string;
  vmLocation: string;
  heartbeatStaleAfterSeconds: number;
  cloudProvider?: string;
  /** Provider-native instance type/SKU selected from a compute pool. */
  providerInstanceType?: string | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: NativeVMConfig['architecture'] | null;
  /** 'workspace' (default) or 'deployment'. */
  nodeRole?: 'workspace' | 'deployment';
  /** 'shared' (default) or 'exclusive'. Exclusive deployment nodes accept one environment. */
  nodeMode?: 'shared' | 'exclusive';
  /** Runtime substrate. Defaults to traditional VM. */
  runtime?: 'vm' | 'cf-container';
  /** Capacity pool/source/candidate audit snapshot for auto-provisioned placement. */
  capacityPlacementSnapshot?: CapacityPlacementSnapshot | null;
}

export interface ProvisionedNode {
  id: string;
  userId: string;
  name: string;
  status: string;
  vmSize: string;
  vmLocation: string;
  cloudProvider: string | null;
  providerInstanceType: string | null;
  providerInstanceBootDiskSizeGb: number | null;
  providerInstanceImage: string | null;
  providerInstanceArchitecture: string | null;
  runtime: string;
  ipAddress: string | null;
  lastHeartbeatAt: string | null;
  healthStatus: string;
  heartbeatStaleAfterSeconds: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export class CapacityPoolNodeLimitExceededError extends AppError {
  constructor() {
    super(
      409,
      'CAPACITY_POOL_NODE_LIMIT',
      'Your compute pool has reached its node limit. Delete an idle node or ask the pool owner to raise the limit in Infrastructure.'
    );
    // TaskRunner uses this name to release its provisioning lease and wait for capacity.
    this.name = 'CapacityPoolNodeLimitExceededError';
  }
}

function isCapacityPoolNodeLimitViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error && current.message.includes('capacity_pool_node_limit')) {
      return true;
    }
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

export async function createNodeRecord(env: Env, input: CreateNodeInput): Promise<ProvisionedNode> {
  const db = drizzle(env.DATABASE, { schema });
  const now = new Date().toISOString();
  const nodeId = ulid();
  const capacitySnapshotValues = capacityPlacementSnapshotDbValues(input.capacityPlacementSnapshot);

  try {
    await db.insert(schema.nodes).values({
      id: nodeId,
      userId: input.userId,
      credentialAttributionUserId: input.credentialAttributionUserId ?? input.userId,
      credentialAttributionProjectId:
        input.credentialAttributionSource === 'project'
          ? (input.credentialAttributionProjectId ?? null)
          : null,
      credentialAttributionSource: input.credentialAttributionSource ?? 'user',
      name: input.name,
      status: 'creating',
      taskProvisioned: input.taskProvisioned ?? false,
      vmSize: input.vmSize,
      vmLocation: input.vmLocation,
      cloudProvider: input.cloudProvider ?? null,
      healthStatus: 'stale',
      heartbeatStaleAfterSeconds: input.heartbeatStaleAfterSeconds,
      nodeRole: input.nodeRole ?? 'workspace',
      nodeMode: input.nodeMode ?? 'shared',
      runtime: input.runtime ?? 'vm',
      runtimeIncarnationId: crypto.randomUUID(),
      // This newly inserted VM placeholder has never reached a provider. The
      // provisioner's incarnation claim clears this proof before external create.
      // Container allocation follows a separate path without that claim.
      runtimeTerminationConfirmedAt: (input.runtime ?? 'vm') === 'vm' ? now : null,
      ...capacitySnapshotValues,
      providerInstanceType:
        input.providerInstanceType ?? capacitySnapshotValues.providerInstanceType,
      providerInstanceBootDiskSizeGb:
        input.providerInstanceBootDiskSizeGb ??
        capacitySnapshotValues.providerInstanceBootDiskSizeGb,
      providerInstanceImage:
        input.providerInstanceImage ?? capacitySnapshotValues.providerInstanceImage,
      providerInstanceArchitecture:
        input.providerInstanceArchitecture ?? capacitySnapshotValues.providerInstanceArchitecture,
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    if (isCapacityPoolNodeLimitViolation(error)) {
      throw new CapacityPoolNodeLimitExceededError();
    }
    throw error;
  }

  return {
    id: nodeId,
    userId: input.userId,
    name: input.name,
    status: 'creating',
    vmSize: input.vmSize,
    vmLocation: input.vmLocation,
    cloudProvider: input.cloudProvider ?? null,
    providerInstanceType: input.providerInstanceType ?? capacitySnapshotValues.providerInstanceType,
    providerInstanceBootDiskSizeGb:
      input.providerInstanceBootDiskSizeGb ?? capacitySnapshotValues.providerInstanceBootDiskSizeGb,
    providerInstanceImage:
      input.providerInstanceImage ?? capacitySnapshotValues.providerInstanceImage,
    providerInstanceArchitecture:
      input.providerInstanceArchitecture ?? capacitySnapshotValues.providerInstanceArchitecture,
    runtime: input.runtime ?? 'vm',
    ipAddress: null,
    lastHeartbeatAt: null,
    healthStatus: 'stale',
    heartbeatStaleAfterSeconds: input.heartbeatStaleAfterSeconds,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
  };
}
