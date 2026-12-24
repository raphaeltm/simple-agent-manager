/**
 * Typed defaults, ranges and descriptions for Operations telemetry and approved-action
 * tunables. Import-free so the admin settings registry can depend on it without a cycle.
 */
export const OPERATIONS_TELEMETRY_DEFAULTS = {
  nodeDecisionLogRetentionDays: 14,
  nodeDecisionDedupeWindowMs: 30 * 60 * 1000,
  nodeLogCaptureRetentionDays: 7,
  nodeLogCaptureTimeoutMs: 5_000,
  nodeLogCaptureLinesPerSource: 300,
  nodeLogCaptureMaxBytes: 1_000_000,
  nodeLogCaptureHeartbeatFreshnessMs: 10 * 60 * 1000,
  snapshotTracesPerSession: 10,
  snapshotTraceRetentionDays: 30,
  snapshotManifestScrubBatchSize: 25,
  actionApprovalTtlMs: 60 * 60 * 1000,
  actionApprovalRetentionDays: 90,
  debugAgentTraceRetentionDays: 180,
  debugAgentTraceWriteTimeoutMs: 5_000,
  memoryPredictionRetentionDays: 180,
  memoryPredictionTimeoutMs: 5_000,
  memoryPredictionHistoryTasks: 300,
} as const;

export type OperationsTelemetrySettingKey = keyof typeof OPERATIONS_TELEMETRY_DEFAULTS;
export type OperationsTelemetrySettingName = `operations.${OperationsTelemetrySettingKey}`;

export const OPERATIONS_TELEMETRY_RANGES: Record<
  OperationsTelemetrySettingKey,
  { min: number; max: number }
> = {
  nodeDecisionLogRetentionDays: { min: 1, max: 365 },
  nodeDecisionDedupeWindowMs: { min: 60_000, max: 24 * 60 * 60 * 1000 },
  nodeLogCaptureRetentionDays: { min: 1, max: 90 },
  nodeLogCaptureTimeoutMs: { min: 500, max: 30_000 },
  nodeLogCaptureLinesPerSource: { min: 10, max: 1000 },
  nodeLogCaptureMaxBytes: { min: 10_000, max: 10_000_000 },
  nodeLogCaptureHeartbeatFreshnessMs: { min: 60_000, max: 24 * 60 * 60 * 1000 },
  snapshotTracesPerSession: { min: 1, max: 100 },
  snapshotTraceRetentionDays: { min: 1, max: 365 },
  snapshotManifestScrubBatchSize: { min: 1, max: 500 },
  actionApprovalTtlMs: { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 },
  actionApprovalRetentionDays: { min: 1, max: 365 },
  debugAgentTraceRetentionDays: { min: 1, max: 365 },
  debugAgentTraceWriteTimeoutMs: { min: 500, max: 30_000 },
  memoryPredictionRetentionDays: { min: 1, max: 730 },
  memoryPredictionTimeoutMs: { min: 100, max: 30_000 },
  memoryPredictionHistoryTasks: { min: 1, max: 2_000 },
};

export const OPERATIONS_TELEMETRY_DESCRIPTIONS: Record<OperationsTelemetrySettingKey, string> = {
  nodeDecisionLogRetentionDays: 'Days to keep node keep/kill decision log rows.',
  nodeDecisionDedupeWindowMs:
    'Milliseconds before an identical repeated cleanup-sweep decision about a node is logged again.',
  nodeLogCaptureRetentionDays:
    'Days to keep black box node log captures (raw VM logs) before deletion.',
  nodeLogCaptureTimeoutMs:
    'Maximum milliseconds a black box log capture may add before node teardown proceeds.',
  nodeLogCaptureLinesPerSource:
    'Log lines captured per source (vm-agent, systemd, cloud-init) in a black box capture.',
  nodeLogCaptureMaxBytes: 'Maximum uncompressed bytes stored per black box node log capture.',
  nodeLogCaptureHeartbeatFreshnessMs:
    'A node must have sent a heartbeat this recently for teardown to attempt a log capture.',
  snapshotTracesPerSession: 'Sleep/checkpoint/wake step traces kept per chat session.',
  snapshotTraceRetentionDays: 'Days to keep sleep/checkpoint/wake step traces.',
  snapshotManifestScrubBatchSize:
    'Stored session snapshot manifests rewritten per hourly run to remove signed URLs left by older VM agents.',
  actionApprovalTtlMs:
    'Milliseconds an Operations action request waits for a decision, and an approval then stays executable.',
  actionApprovalRetentionDays:
    'Days to keep decided, expired and executed Operations action approval records.',
  debugAgentTraceRetentionDays:
    'Days to keep full debugging-agent run traces (redacted prompts, tool calls and results) in R2.',
  debugAgentTraceWriteTimeoutMs:
    'Maximum milliseconds saving a debugging-agent run trace may add to a diagnosis before it is abandoned.',
  memoryPredictionRetentionDays: 'Days to keep shadow memory predictions.',
  memoryPredictionTimeoutMs:
    'Maximum milliseconds recording shadow memory predictions may take after a task is dispatched.',
  memoryPredictionHistoryTasks:
    'Most recent tasks of a project looked at for the project-history memory prediction.',
};
