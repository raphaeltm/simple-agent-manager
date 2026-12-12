import { legacyNodeVcpuEstimate } from '@simple-agent-manager/scheduler-core';
import type { ActiveComputeSession, CredentialSource } from '@simple-agent-manager/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';

// =============================================================================
// Start / Stop Tracking
// =============================================================================

export interface StartComputeTrackingInput {
  /** Stable record identity for a replayable creation continuation. */
  idempotencyKey?: string;
  userId: string;
  workspaceId: string;
  nodeId: string;
  vmSize: string;
  cloudProvider?: string | null;
  providerInstanceType?: string | null;
  providerInstanceVcpuCount?: number | null;
  providerInstanceMemoryMb?: number | null;
  providerInstanceDiskGb?: number | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
  observedProviderInstanceType?: string | null;
  observedProviderInstanceVcpuCount?: number | null;
  observedProviderInstanceMemoryMb?: number | null;
  observedProviderInstanceDiskGb?: number | null;
  observedHardwareJson?: string | null;
  observedHardwareSource?: string | null;
  providerInstancePriceDisplay?: string | null;
  providerInstancePriceCurrency?: string | null;
  providerInstancePriceMonthlyCents?: number | null;
  providerInstancePriceHourlyMicros?: number | null;
  credentialSource?: CredentialSource;
}

type ComputeHardwareInput = Pick<
  StartComputeTrackingInput,
  | 'providerInstanceType'
  | 'providerInstanceVcpuCount'
  | 'providerInstanceMemoryMb'
  | 'providerInstanceDiskGb'
  | 'providerInstanceBootDiskSizeGb'
  | 'providerInstanceImage'
  | 'providerInstanceArchitecture'
  | 'observedProviderInstanceType'
  | 'observedProviderInstanceVcpuCount'
  | 'observedProviderInstanceMemoryMb'
  | 'observedProviderInstanceDiskGb'
  | 'observedHardwareJson'
  | 'observedHardwareSource'
>;

/** One CPU metering contract for workspace records and node-lifetime accounting. */
export function resolveComputeVcpuCount(
  input: ComputeHardwareInput,
  historical?: {
    bookedVcpuCount?: number | null;
    legacyNode?: { vmSize: string; cloudProvider?: string | null };
  }
): {
  vcpuCount: number | null;
  vcpuCountSource: NonNullable<ActiveComputeSession['vcpuCountSource']>;
} {
  const positiveCount = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
  const observed = positiveCount(input.observedProviderInstanceVcpuCount);
  if (observed !== null) return { vcpuCount: observed, vcpuCountSource: 'observed' };
  const planned = positiveCount(input.providerInstanceVcpuCount);
  if (planned !== null) return { vcpuCount: planned, vcpuCountSource: 'planned' };
  const booked = positiveCount(historical?.bookedVcpuCount);
  if (booked !== null) return { vcpuCount: booked, vcpuCountSource: 'recorded' };

  // Any native plan/observation identifies a modern row. Its missing CPU cannot
  // be invented from an unrelated compatibility label, even on partial rows.
  const hasNativeEvidence = Object.values(computeHardwareInput(input)).some(
    (value) => value !== null && value !== undefined && value !== ''
  );
  if (!hasNativeEvidence && historical?.legacyNode) {
    const estimate = legacyNodeVcpuEstimate(historical.legacyNode);
    if (estimate !== null)
      return { vcpuCount: estimate, vcpuCountSource: 'compatibility-estimate' };
  }
  return { vcpuCount: null, vcpuCountSource: 'unknown' };
}

/** Explicit hardware projection: unrelated row fields must not imply native evidence. */
function computeHardwareInput(input: ComputeHardwareInput): ComputeHardwareInput {
  return {
    providerInstanceType: input.providerInstanceType,
    providerInstanceVcpuCount: input.providerInstanceVcpuCount,
    providerInstanceMemoryMb: input.providerInstanceMemoryMb,
    providerInstanceDiskGb: input.providerInstanceDiskGb,
    providerInstanceBootDiskSizeGb: input.providerInstanceBootDiskSizeGb,
    providerInstanceImage: input.providerInstanceImage,
    providerInstanceArchitecture: input.providerInstanceArchitecture,
    observedProviderInstanceType: input.observedProviderInstanceType,
    observedProviderInstanceVcpuCount: input.observedProviderInstanceVcpuCount,
    observedProviderInstanceMemoryMb: input.observedProviderInstanceMemoryMb,
    observedProviderInstanceDiskGb: input.observedProviderInstanceDiskGb,
    observedHardwareJson: input.observedHardwareJson,
    observedHardwareSource: input.observedHardwareSource,
  };
}

/** Insert a compute_usage row when a workspace starts running. */
export async function startComputeTracking(
  db: DrizzleD1Database<typeof schema>,
  input: StartComputeTrackingInput
): Promise<string> {
  const id = input.idempotencyKey ?? ulid();
  const { vcpuCount } = resolveComputeVcpuCount(input);
  if (vcpuCount === null) {
    throw new Error('Compute tracking requires observed or configured native vCPU hardware');
  }
  const now = new Date().toISOString();

  const insert = db.insert(schema.computeUsage).values({
    id,
    userId: input.userId,
    workspaceId: input.workspaceId,
    nodeId: input.nodeId,
    serverType: input.vmSize,
    vcpuCount,
    providerInstanceType: input.providerInstanceType ?? null,
    providerInstanceVcpuCount: input.providerInstanceVcpuCount ?? null,
    providerInstanceMemoryMb: input.providerInstanceMemoryMb ?? null,
    providerInstanceDiskGb: input.providerInstanceDiskGb ?? null,
    providerInstanceBootDiskSizeGb: input.providerInstanceBootDiskSizeGb ?? null,
    providerInstanceImage: input.providerInstanceImage ?? null,
    providerInstanceArchitecture: input.providerInstanceArchitecture ?? null,
    observedProviderInstanceType: input.observedProviderInstanceType ?? null,
    observedProviderInstanceVcpuCount: input.observedProviderInstanceVcpuCount ?? null,
    observedProviderInstanceMemoryMb: input.observedProviderInstanceMemoryMb ?? null,
    observedProviderInstanceDiskGb: input.observedProviderInstanceDiskGb ?? null,
    observedHardwareJson: input.observedHardwareJson ?? null,
    observedHardwareSource: input.observedHardwareSource ?? null,
    providerInstancePriceDisplay: input.providerInstancePriceDisplay ?? null,
    providerInstancePriceCurrency: input.providerInstancePriceCurrency ?? null,
    providerInstancePriceMonthlyCents: input.providerInstancePriceMonthlyCents ?? null,
    providerInstancePriceHourlyMicros: input.providerInstancePriceHourlyMicros ?? null,
    credentialSource: input.credentialSource ?? 'user',
    startedAt: now,
    createdAt: now,
  });

  if (input.idempotencyKey) await insert.onConflictDoNothing({ target: schema.computeUsage.id });
  else await insert;

  log.info('compute-usage: started tracking', {
    id,
    workspaceId: input.workspaceId,
    vcpuCount,
    credentialSource: input.credentialSource ?? 'user',
  });

  return id;
}

/** Set ended_at on all open compute_usage rows for a workspace. */
export async function stopComputeTracking(
  db: DrizzleD1Database<typeof schema>,
  workspaceId: string
): Promise<number> {
  const now = new Date().toISOString();

  await db
    .update(schema.computeUsage)
    .set({ endedAt: now })
    .where(
      and(eq(schema.computeUsage.workspaceId, workspaceId), isNull(schema.computeUsage.endedAt))
    );

  // D1 does not expose rows_affected via Drizzle; log unconditionally on attempt.
  log.info('compute-usage: stopped tracking', { workspaceId });
  return 0;
}

// =============================================================================
// Usage Calculation
// =============================================================================

/** Get the start and end of the current calendar month in ISO format. */
export function getCurrentPeriodBounds(): { start: string; end: string } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));
  return { start: start.toISOString(), end: end.toISOString() };
}

// =============================================================================
// Orphan Cleanup
// =============================================================================

/** Close compute_usage rows for workspaces that are stopped/deleted but still have open metering. */
export async function closeOrphanedComputeUsage(
  db: DrizzleD1Database<typeof schema>
): Promise<number> {
  const now = new Date().toISOString();

  // Find open compute_usage rows where workspace is stopped/evicted/deleted/missing
  const orphans = await db
    .select({
      computeId: schema.computeUsage.id,
      workspaceId: schema.computeUsage.workspaceId,
      workspaceStatus: schema.workspaces.status,
      workspaceUpdatedAt: schema.workspaces.updatedAt,
    })
    .from(schema.computeUsage)
    .leftJoin(schema.workspaces, eq(schema.computeUsage.workspaceId, schema.workspaces.id))
    .where(
      and(
        isNull(schema.computeUsage.endedAt),
        sql`(${schema.workspaces.id} IS NULL OR ${schema.workspaces.status} IN ('stopped', 'evicted', 'deleted', 'error'))`
      )
    );

  if (orphans.length === 0) return 0;

  let closed = 0;
  for (const orphan of orphans) {
    // Use workspace's updatedAt if available, otherwise use now
    const endedAt = orphan.workspaceUpdatedAt ?? now;

    await db
      .update(schema.computeUsage)
      .set({ endedAt })
      .where(eq(schema.computeUsage.id, orphan.computeId));

    closed++;
  }

  if (closed > 0) {
    log.info('compute-usage: closed orphaned records', { count: closed });
  }

  return closed;
}
