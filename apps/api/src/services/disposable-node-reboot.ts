import { ProviderError } from '@simple-agent-manager/providers';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { errors } from '../middleware/error';
import { type DisposableRebootPlan, readDisposableRebootPlan } from './disposable-node-reboot-plan';
import {
  claimRebootTest,
  type DisposableRebootRecord,
  readRebootRecord,
} from './disposable-node-reboot-store';
import { getRuntimeLimits } from './limits';
import { getNodeSystemInfoFromNode } from './node-agent-diagnostics';
import { expectedNodeOwnershipLabels, resolvePinnedNodeProvider } from './node-teardown-authority';

// Linux /proc/uptime truncates to centiseconds. This is format precision, not a time budget.
const HOST_UPTIME_RESOLUTION_MS = 10;

function hostUptime(value: unknown): number {
  if (
    typeof value !== 'object' || value === null ||
    !('hostUptimeSource' in value) || value.hostUptimeSource !== 'proc-uptime-live-v1'
  )
    throw errors.conflict(
      'Agent does not provide live host uptime; provision this disposable node with the current VM agent before resetting'
    );
  if (typeof value !== 'object' || value === null || !('uptime' in value))
    throw errors.conflict('Host uptime evidence is missing');
  const uptime = value.uptime;
  if (
    typeof uptime !== 'object' ||
    uptime === null ||
    !('seconds' in uptime) ||
    typeof uptime.seconds !== 'number' ||
    !Number.isFinite(uptime.seconds) ||
    uptime.seconds <= 0
  )
    throw errors.conflict('Host uptime evidence is invalid');
  return uptime.seconds;
}

async function target(env: Env, plan: DisposableRebootPlan) {
  const db = drizzle(env.DATABASE, { schema });
  const [node] = await db
    .select()
    .from(schema.nodes)
    .where(and(eq(schema.nodes.id, plan.nodeId), eq(schema.nodes.userId, plan.userId)))
    .limit(1);
  if (
    !node ||
    node.runtime !== 'vm' ||
    node.nodeClass !== 'managed' ||
    node.nodeRole !== 'workspace' ||
    node.status !== 'running' ||
    node.cloudProvider !== 'gcp' ||
    node.providerInstanceId !== plan.instanceId ||
    node.runtimeIncarnationId !== plan.incarnation ||
    node.vmLocation !== plan.location ||
    node.runtimeTerminationConfirmedAt ||
    node.providerDeletionRequestedAt
  )
    throw errors.conflict('Disposable reboot target identity or lifecycle changed');
  return { db, node };
}

function summary(record: DisposableRebootRecord) {
  return {
    nodeId: record.node_id,
    instanceId: record.instance_id,
    incarnation: record.incarnation,
    requestId: record.request_id,
    requestedAt: record.requested_at,
    deadlineAt: record.deadline_at,
    dispatch: record.dispatch_state,
    dispatchError: record.dispatch_error,
    recovery: 'unproven' as const,
  };
}

export async function startDisposableNodeReboot(
  env: Env,
  nodeId: string,
  userId: string,
  confirmation: { confirmInstanceId: string; confirmIncarnation: string }
) {
  const plan = await readDisposableRebootPlan(env, nodeId, userId);
  if (
    confirmation.confirmInstanceId !== plan.instanceId ||
    confirmation.confirmIncarnation !== plan.incarnation
  )
    throw errors.conflict('Exact disposable node confirmation does not match authorization');
  const { db, node } = await target(env, plan);
  const existing = await readRebootRecord(env, nodeId);
  if (existing) return summary(existing);
  const resolved = await resolvePinnedNodeProvider(db, node, env);
  if (
    resolved?.providerName !== 'gcp' ||
    !resolved.provider.requestVMReboot ||
    !resolved.provider.getVMRebootStatus
  )
    throw errors.conflict(
      'Pinned provider does not support reboot tests; no credential fallback is allowed'
    );
  const uptime = hostUptime(await getNodeSystemInfoFromNode(nodeId, env, userId));
  const claimed = await claimRebootTest(env, plan, uptime);
  const record = await readRebootRecord(env, nodeId);
  if (!record)
    throw errors.conflict('Node must contain only the authorized running exclusive workspace');
  if (!claimed) return summary(record);
  // Persisted unknown BEFORE dispatch. A crash/lost reply never grants a second send.
  await target(env, plan);
  if (Date.now() >= plan.expiresAt || Date.now() >= Date.parse(record.deadline_at))
    throw errors.conflict(
      'Reboot authorization expired before dispatch; inspect without resending'
    );
  try {
    const result = await resolved.provider.requestVMReboot(
      {
        id: plan.instanceId,
        location: plan.location,
        providerScope: plan.providerScope,
        labels: expectedNodeOwnershipLabels(node, env),
      },
      record.request_id,
      {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(plan.expiresAt, Date.parse(record.deadline_at)) - Date.now())
        ),
      }
    );
    await env.DATABASE.prepare(
      "UPDATE disposable_node_reboot_tests SET ticket = ?,dispatch_state = 'accepted' WHERE node_id = ? AND request_id = ?"
    )
      .bind(result.ticket, nodeId, record.request_id)
      .run();
  } catch (error) {
    // Unknown includes provider refusal, transport failure and a cut-off persistence write.
    // Keep the fence; no automatic retry, fallback credential, VM or name.
    const reason =
      error instanceof ProviderError &&
      error.statusCode &&
      error.statusCode >= 400 &&
      error.statusCode < 500
        ? `provider_rejected_http_${error.statusCode}: verify exact identity, numeric reset support and compute.instances.reset; this node will not be retried`
        : 'dispatch_unconfirmed: inspect provider operation and node boot evidence; never resend this test';
    await env.DATABASE.prepare(
      'UPDATE disposable_node_reboot_tests SET dispatch_error = ? WHERE node_id = ? AND request_id = ?'
    )
      .bind(reason, nodeId, record.request_id)
      .run();
  }
  const current = await readRebootRecord(env, nodeId);
  if (!current) throw errors.conflict('Reboot record vanished; inspect provider without resending');
  return summary(current);
}

export async function inspectDisposableNodeReboot(env: Env, nodeId: string, userId: string) {
  const plan = await readDisposableRebootPlan(env, nodeId, userId, false);
  const { db, node } = await target(env, plan);
  const record = await readRebootRecord(env, nodeId);
  if (!record) throw errors.notFound('Reboot test');
  if (
    record.user_id !== userId ||
    record.instance_id !== node.providerInstanceId ||
    record.incarnation !== node.runtimeIncarnationId ||
    record.provider_scope !== plan.providerScope ||
    record.workspace_id !== plan.workspaceId
  )
    throw errors.conflict('Reboot record identity changed');
  const base = summary(record);
  if (Date.now() >= Date.parse(record.deadline_at)) return { ...base, recovery: 'timed_out' };
  if (!record.ticket || record.dispatch_state !== 'accepted') return base;
  const resolved = await resolvePinnedNodeProvider(db, node, env);
  if (resolved?.providerName !== 'gcp' || !resolved.provider.getVMRebootStatus)
    throw errors.conflict('Exact pinned reboot provider is unavailable');
  const provider = await resolved.provider.getVMRebootStatus(record.ticket);
  if (provider.state !== 'complete') return { ...base, provider };
  // The versioned marker attests a direct host /proc/uptime read after this request starts.
  // Full system metrics may be cached; cached uptime or agent process age cannot prove a boot.
  const observedAt = Date.now();
  let uptime: number;
  try {
    uptime = hostUptime(await getNodeSystemInfoFromNode(nodeId, env, userId));
  } catch {
    return {
      ...base,
      provider,
      recovery: Date.now() >= Date.parse(record.deadline_at) ? 'timed_out' : 'unproven',
      diagnostic: 'host_boot_evidence_unavailable',
    };
  }
  const receivedAt = Date.now();
  const fresh = await target(env, plan);
  if (Date.now() >= Date.parse(record.deadline_at))
    return { ...base, provider, recovery: 'timed_out' };
  const heartbeat = Date.parse(fresh.node.lastHeartbeatAt ?? '');
  const requested = Date.parse(record.requested_at);
  // Claim time is not send time: token exchange or the final provider lookup can be delayed.
  // Require a boot after THIS reset operation's authoritative startTime, not an unrelated boot
  // between the durable claim and provider dispatch.
  const started = Date.parse(provider.startedAt);
  const bootedAfterDispatch =
    Number.isFinite(started) &&
    started >= requested &&
    observedAt - uptime * 1000 - HOST_UPTIME_RESOLUTION_MS >= started;
  const currentHeartbeat =
    heartbeat > requested &&
    heartbeat > receivedAt - uptime * 1000 &&
    heartbeat <= Date.now() &&
    Date.now() - heartbeat <= getRuntimeLimits(env).nodeHeartbeatStaleSeconds * 1000;
  return {
    ...base,
    provider,
    recovery: bootedAfterDispatch && currentHeartbeat ? 'recovered' : 'unproven',
    uptimeSeconds: uptime,
    heartbeatAt: fresh.node.lastHeartbeatAt,
  };
}
