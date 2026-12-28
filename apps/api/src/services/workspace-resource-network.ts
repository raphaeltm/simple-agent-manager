import { sql } from 'drizzle-orm';

import * as schema from '../db/schema';
import type {
  ResourceSamplePoint,
  WorkspaceResourceSummaryPayload,
} from './workspace-resource-codec';

export interface NetworkBytes {
  networkReceivedBytes: number;
  networkSentBytes: number;
}

export interface NetworkSummary extends NetworkBytes {
  networkSampleCount: number;
}

export function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function hasNetworkBytes(
  value: Record<string, unknown>
): value is NetworkBytes & Record<string, unknown> {
  return isCounter(value.networkReceivedBytes) && isCounter(value.networkSentBytes);
}

/** Network totals come from measured intervals only, never from unverified upload metadata. */
export function chunkSummary(
  input: WorkspaceResourceSummaryPayload,
  samples: readonly ResourceSamplePoint[] = []
) {
  const summary = { ...input };
  delete summary.networkSentBytes;
  delete summary.networkReceivedBytes;
  delete summary.networkSampleCount;
  delete summary.networkAudit;
  let sent = 0;
  let received = 0;
  let count = 0;
  for (const sample of samples) {
    if (sample.gap || sample.unsupported || !hasNetworkBytes(sample)) continue;
    sent += sample.networkSentBytes;
    received += sample.networkReceivedBytes;
    count++;
  }
  if (count > 0) {
    summary.networkSentBytes = sent;
    summary.networkReceivedBytes = received;
    summary.networkSampleCount = count;
  }
  return summary;
}

// Keep cumulative totals under the existing chunk-identity guard. An omitted
// counter on either side cannot erase a measured zero or create a measurement.
export function mergeNetworkSummary() {
  const current = schema.workspaceResourceSummaries.summaryJson;
  const previous = sql`CASE WHEN json_valid(${current}) THEN ${current} ELSE '{}' END`;
  return sql`CASE
    WHEN json_extract(${previous}, '$.networkSampleCount') IS NULL
      AND json_extract(excluded.summary_json, '$.networkSampleCount') IS NULL
    THEN excluded.summary_json
    ELSE json_set(excluded.summary_json,
      '$.networkReceivedBytes', coalesce(json_extract(${previous}, '$.networkReceivedBytes'), 0)
        + coalesce(json_extract(excluded.summary_json, '$.networkReceivedBytes'), 0),
      '$.networkSentBytes', coalesce(json_extract(${previous}, '$.networkSentBytes'), 0)
        + coalesce(json_extract(excluded.summary_json, '$.networkSentBytes'), 0),
      '$.networkSampleCount', coalesce(json_extract(${previous}, '$.networkSampleCount'), 0)
        + coalesce(json_extract(excluded.summary_json, '$.networkSampleCount'), 0)
    ) END`;
}

export function readNetworkSummary(value: unknown): Partial<NetworkSummary> {
  if (value == null || typeof value !== 'object' || !('networkSampleCount' in value)) return {};
  const { networkSampleCount } = value;
  if (!isCounter(networkSampleCount) || !networkSampleCount || !hasNetworkBytes(value)) return {};
  const { networkReceivedBytes, networkSentBytes } = value;
  return { networkReceivedBytes, networkSentBytes, networkSampleCount };
}
