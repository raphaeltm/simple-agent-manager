/**
 * Compare-and-set predicates and small helpers for `provisionNode`. Split out of
 * `node-provisioning.ts` (rule 18); behavior unchanged.
 */
import { isTransientCapacityError, ProviderError } from '@simple-agent-manager/providers';
import { and, eq, sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { releaseNodeIngressBeforeVm } from './node-provisioning-ingress';

const NODE_ERROR_MESSAGE_MAX_LENGTH = 500;

export type ProvisionNodeRow = typeof schema.nodes.$inferSelect;

export function isProviderCreateRejectedBeforeVmIdentity(
  providerName: string,
  err: unknown
): boolean {
  if (
    providerName !== 'hetzner' ||
    !(err instanceof ProviderError) ||
    err.providerName !== 'hetzner' ||
    err.statusCode === undefined
  ) {
    return false;
  }

  return (
    // These are replies to Hetzner's create POST, which allocates nothing on refusal.
    // Permission 403 is distinct from quota 403; both are definitive rejected requests.
    err.statusCode === 401 ||
    (err.statusCode === 403 && err.category === 'auth_error') ||
    err.statusCode === 412 ||
    isTransientCapacityError(err) ||
    err.category === 'quota_exceeded'
  );
}

export function creatingProvisioningPredicate(
  node: ProvisionNodeRow,
  runtimeIncarnationId: string | null,
  providerInstanceId: string | null = node.providerInstanceId
) {
  return and(
    eq(schema.nodes.id, node.id),
    eq(schema.nodes.userId, node.userId),
    eq(schema.nodes.status, 'creating'),
    eq(schema.nodes.runtime, 'vm'),
    eq(schema.nodes.nodeClass, 'managed'),
    sql`${schema.nodes.providerInstanceId} IS ${providerInstanceId}`,
    sql`${schema.nodes.runtimeIncarnationId} IS ${runtimeIncarnationId}`
  );
}

export function providerIdentityRecordPredicate(
  node: ProvisionNodeRow,
  runtimeIncarnationId: string | null
) {
  return and(
    eq(schema.nodes.id, node.id),
    eq(schema.nodes.userId, node.userId),
    eq(schema.nodes.runtime, 'vm'),
    eq(schema.nodes.nodeClass, 'managed'),
    sql`${schema.nodes.runtimeIncarnationId} IS ${runtimeIncarnationId}`,
    sql`${schema.nodes.status} NOT IN ('deleted', 'stopped')`
  );
}

export function d1WriteChanged(
  result: { meta?: { changes?: number | null } } | undefined
): boolean {
  return (result?.meta?.changes ?? 0) === 1;
}

/**
 * Release one incarnation's tunnel when the caller KNOWS no VM can still use it: no provider
 * create was ever requested, or the provider confirmed the VM deleted. Never throws.
 */
export async function releaseTunnelBeforeVm(
  env: Env,
  nodeId: string,
  runtimeIncarnationId: string,
  reason = 'provisioning_failed_before_vm'
): Promise<void> {
  await releaseNodeIngressBeforeVm(env, nodeId, runtimeIncarnationId, reason);
}

/**
 * A durable allocation that ENDED (failed or exhausted) with positive evidence that no attempt
 * ever sent the provider create POST (`providerCreateRequested === false`, persisted before
 * every POST) owns no VM, so its tunnel is released now instead of waiting for node teardown.
 * Absent evidence (`true`, or an intent from before the field existed) keeps the tunnel: a VM
 * may hold its token. Never throws.
 */
export async function releaseDurableTunnelBeforeVm(
  env: Env,
  intent: {
    input: { nodeId: string };
    incarnationId: string;
    providerCreateRequested?: boolean;
  }
): Promise<void> {
  if (intent.providerCreateRequested !== false) return;
  await releaseTunnelBeforeVm(
    env,
    intent.input.nodeId,
    intent.incarnationId,
    'durable_provisioning_ended_before_vm'
  );
}

export function truncateNodeErrorMessage(message: string): string {
  return message.length > NODE_ERROR_MESSAGE_MAX_LENGTH
    ? message.slice(0, NODE_ERROR_MESSAGE_MAX_LENGTH) + '...'
    : message;
}
