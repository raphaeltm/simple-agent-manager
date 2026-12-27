/**
 * Runtime settings for the Operations project's read-only tools (the "Operations" category in
 * Admin → Settings). Pure data so the admin settings registry can import it without a cycle;
 * `resolveFleetOpsSettings` (./settings.ts) reads them in one batch.
 *
 * Plan: idea 01M6GGY1QPGG4D40HG0PVGQS3R. Policy a35180d5 requires raw debug packages to have
 * bounded retention, which is `operations.debugPackageRetentionDays`.
 */
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MIB = 1024 * 1024;

/** Hours a pending incident may go undispatched before the queue counts as stalled. */
export const DEFAULT_INCIDENT_DISPATCH_STALL_HOURS = 24;
/** Incident ideas the hourly reconciliation handles per batch (one Durable Object read each). */
export const DEFAULT_INCIDENT_IDEA_RECONCILE_BATCH_SIZE = 25;
/** Milliseconds the hourly incident-idea reconciliation keeps working before it stops. */
export const DEFAULT_INCIDENT_IDEA_RECONCILE_DEADLINE_MS = 20_000;
/** Hours of a watched incident's history its recent-frequency measure covers (7 days). */
export const DEFAULT_INCIDENT_WATCH_RECENT_WINDOW_HOURS = 7 * 24;
/** Hours over which a watched incident's spike is measured. */
export const DEFAULT_INCIDENT_WATCH_SPIKE_WINDOW_HOURS = 24;
/** Occurrences inside the spike window that return a watched incident to triage. */
export const DEFAULT_INCIDENT_WATCH_SPIKE_MIN_OCCURRENCES = 50;
/** How many times its earlier rate the spike window must reach to count as a spike. */
export const DEFAULT_INCIDENT_WATCH_SPIKE_BASELINE_MULTIPLIER = 3;
/** Hours without an occurrence after which a watched incident expires (14 days). */
export const DEFAULT_INCIDENT_WATCH_QUIET_EXPIRY_HOURS = 14 * 24;

export const FLEET_OPS_SETTINGS = [
  {
    name: 'operations.debugPackageRetentionDays',
    key: 'debugPackageRetentionDays',
    defaultValue: 7,
    description:
      'Days a captured node debug package stays in the Operations project library before the daily purge deletes it.',
    range: { min: 1, max: 90 },
  },
  {
    name: 'operations.debugPackageMaxBytes',
    key: 'debugPackageMaxBytes',
    defaultValue: 20 * MIB,
    description:
      'Largest node debug package, in bytes, an Operations agent may capture. Capture stops reading and fails past this size. Capture holds the package and its encrypted copy in Worker memory, so the maximum leaves headroom under the 128 MB Worker limit.',
    range: { min: MIB, max: 32 * MIB },
  },
  {
    name: 'operations.debugPackagePurgeBatchSize',
    key: 'debugPackagePurgeBatchSize',
    defaultValue: 50,
    description:
      'Expired debug packages the daily purge deletes per batch. A batch is one statement, so the maximum stays under the database parameter limit; the purge runs batches until none are left or its deadline passes.',
    range: { min: 1, max: 90 },
  },
  {
    name: 'operations.debugPackagePurgeDeadlineMs',
    key: 'debugPackagePurgeDeadlineMs',
    defaultValue: 20_000,
    description:
      'Milliseconds the daily debug package purge keeps deleting batches before it stops; anything left continues the next day.',
    range: { min: 1_000, max: 120_000 },
  },
  {
    name: 'operations.opsAnomalyEmptyNodeGraceMs',
    key: 'emptyNodeGraceMs',
    defaultValue: 15 * MINUTE_MS,
    description:
      'Extra milliseconds past the warm-node cleanup grace before a running node with no workspaces counts as an anomaly.',
    range: { min: 0, max: 7 * 24 * HOUR_MS },
  },
  {
    name: 'operations.opsAnomalyTerminalTaskGraceMs',
    key: 'terminalTaskGraceMs',
    defaultValue: 15 * MINUTE_MS,
    description:
      'Milliseconds after a task ends before its still-running workspace counts as an anomaly.',
    range: { min: 0, max: 7 * 24 * HOUR_MS },
  },
  {
    name: 'operations.opsAnomalyIdleTaskMinutes',
    key: 'idleTaskMinutes',
    defaultValue: 60,
    description:
      'Minutes an in-progress task may go without task or workspace activity before it counts as an anomaly.',
    range: { min: 1, max: 7 * 24 * 60 },
  },
  {
    name: 'operations.opsAnomalyDestroyingNodeHours',
    key: 'destroyingNodeHours',
    defaultValue: 6,
    description:
      'Hours a node may stay destroying, counted from its last heartbeat, before its unfinished teardown counts as an anomaly.',
    range: { min: 1, max: 30 * 24 },
  },
  {
    name: 'operations.opsAnomalyWakingMinutes',
    key: 'wakingMinutes',
    defaultValue: 60,
    description:
      'Minutes a sleeping chat may stay waking, counted from its wake claim, before the wake counts as an anomaly.',
    range: { min: 1, max: 30 * 24 * 60 },
  },
  {
    name: 'operations.opsAnomalyLookbackHours',
    key: 'lookbackHours',
    defaultValue: 24,
    description:
      'Hours of snapshot failures and deletion-quarantine reports the anomaly sweep looks back over.',
    range: { min: 1, max: 30 * 24 },
  },
  {
    name: 'operations.opsAnomalyIncidentDispatchStallHours',
    key: 'incidentDispatchStallHours',
    defaultValue: DEFAULT_INCIDENT_DISPATCH_STALL_HOURS,
    description:
      'Hours a pending private incident may wait without ever being dispatched to the incident triage trigger before the anomaly sweep reports the queue as stalled and the incident sweep logs a warning.',
    range: { min: 1, max: 30 * 24 },
  },
  {
    name: 'operations.incidentIdeaReconcileBatchSize',
    key: 'incidentIdeaReconcileBatchSize',
    defaultValue: DEFAULT_INCIDENT_IDEA_RECONCILE_BATCH_SIZE,
    description:
      'Incident ideas the hourly reconciliation checks per batch when it closes ideas of ended incidents, adopts legacy ideas and retitles them. Each batch reads chat links and notes once from the project Durable Object.',
    range: { min: 1, max: 100 },
  },
  {
    name: 'operations.incidentIdeaReconcileDeadlineMs',
    key: 'incidentIdeaReconcileDeadlineMs',
    defaultValue: DEFAULT_INCIDENT_IDEA_RECONCILE_DEADLINE_MS,
    description:
      'Milliseconds the hourly incident-idea reconciliation keeps running batches before it stops; anything left continues the next hour.',
    range: { min: 1_000, max: 120_000 },
  },
  {
    name: 'operations.incidentWatchRecentWindowHours',
    key: 'incidentWatchRecentWindowHours',
    defaultValue: DEFAULT_INCIDENT_WATCH_RECENT_WINDOW_HOURS,
    description:
      "Hours of history behind a watched incident's recent occurrence count (list_incident_queue, get_incident, its idea). Hourly counts older than this are dropped.",
    range: { min: 24, max: 30 * 24 },
  },
  {
    name: 'operations.incidentWatchSpikeWindowHours',
    key: 'incidentWatchSpikeWindowHours',
    defaultValue: DEFAULT_INCIDENT_WATCH_SPIKE_WINDOW_HOURS,
    description:
      "Hours over which a watched incident's occurrences are counted to detect a spike. Capped at the recent window.",
    range: { min: 1, max: 7 * 24 },
  },
  {
    name: 'operations.incidentWatchSpikeMinOccurrences',
    key: 'incidentWatchSpikeMinOccurrences',
    defaultValue: DEFAULT_INCIDENT_WATCH_SPIKE_MIN_OCCURRENCES,
    description:
      'Occurrences inside the spike window, counted since the latest watch decision, that return a watched incident to the triage queue.',
    range: { min: 1, max: 1_000_000 },
  },
  {
    name: 'operations.incidentWatchSpikeBaselineMultiplier',
    key: 'incidentWatchSpikeBaselineMultiplier',
    defaultValue: DEFAULT_INCIDENT_WATCH_SPIKE_BASELINE_MULTIPLIER,
    description:
      "A spike must also reach this many times the incident's average count per spike window over the rest of the recent window, so a steadily noisy watched incident is not re-queued for being noisy.",
    range: { min: 1, max: 100 },
  },
  {
    name: 'operations.incidentWatchQuietExpiryHours',
    key: 'incidentWatchQuietExpiryHours',
    defaultValue: DEFAULT_INCIDENT_WATCH_QUIET_EXPIRY_HOURS,
    description:
      'Hours without an occurrence after which a watched incident expires and its automated idea is closed. A recurrence after that reopens it for triage.',
    range: { min: 24, max: 90 * 24 },
  },
  {
    name: 'operations.opsAnomalyMaxPerClass',
    key: 'anomalyMaxPerClass',
    defaultValue: 25,
    description:
      'Findings the anomaly sweep returns per class. Each class still reports how many it found in total.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'operations.opsNodeLogMaxLines',
    key: 'nodeLogMaxLines',
    defaultValue: 200,
    description: 'Most node log lines one Operations log read returns.',
    range: { min: 1, max: 1_000 },
  },
  {
    name: 'operations.opsNodeLogMaxBytes',
    key: 'nodeLogMaxBytes',
    defaultValue: 64 * 1024,
    description: 'Most bytes of node log text one Operations log read returns.',
    range: { min: 1_024, max: MIB },
  },
  {
    name: 'operations.opsTimelineMaxEvents',
    key: 'timelineMaxEvents',
    defaultValue: 200,
    description: 'Most events one Operations timeline returns after merging every source.',
    range: { min: 10, max: 1_000 },
  },
  {
    name: 'operations.opsTimelinePerSourceLimit',
    key: 'timelinePerSourceLimit',
    defaultValue: 100,
    description: 'Most events one timeline source contributes before merging.',
    range: { min: 5, max: 500 },
  },
  {
    name: 'operations.opsTimelineDefaultWindowHours',
    key: 'timelineDefaultWindowHours',
    defaultValue: 7 * 24,
    description: 'Hours an Operations timeline looks back when the caller gives no start time.',
    range: { min: 1, max: 90 * 24 },
  },
  {
    name: 'operations.opsTimelineFanoutLimit',
    key: 'timelineFanoutLimit',
    defaultValue: 2,
    description:
      'Chat sessions, workspaces and running nodes per timeline that get their own activity, boot log and live node event reads. Each one costs a Durable Object, KV or node request.',
    range: { min: 1, max: 5 },
  },
  {
    name: 'operations.opsEntityGraphRowCap',
    key: 'entityGraphRowCap',
    defaultValue: 25,
    description:
      'Most related tasks, workspaces, agent sessions, snapshots or nodes a session story or timeline reads per table.',
    range: { min: 1, max: 100 },
  },
  {
    name: 'operations.opsWorkerLogDefaultWindowMinutes',
    key: 'workerLogDefaultWindowMinutes',
    defaultValue: 60,
    description:
      'Minutes of Worker logs an Operations log query covers when the caller gives no start time.',
    range: { min: 1, max: 24 * 60 },
  },
  {
    name: 'operations.debugPackageCapturesPerHour',
    key: 'debugPackageCapturesPerHour',
    defaultValue: 20,
    description:
      'Debug package capture attempts one superadmin may make per hour across all Operations tasks. Attempts count even when the node is unreachable or the package is too large.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'operations.restartCredentialMinValidMinutes',
    key: 'restartCredentialMinValidMinutes',
    defaultValue: 60,
    description:
      "Minutes a server's saved callback credential must still be valid for Restart VM agent to go ahead. A healthy server renews at half of its 24-hour lifetime, so its saved credential has about 12 hours left; this margin is reached only after hours of failed renewals.",
    range: { min: 5, max: 720 },
  },
  {
    name: 'operations.deploymentSilenceRaiseAfterMinutes',
    key: 'deploymentSilenceRaiseAfterMinutes',
    defaultValue: 30,
    description:
      "Minutes a deployment server must stay silent before SAM tells an operator and the owner. A deployment server counts as silent after 5 minutes; this wait (at least three times the server's own stale bound) lets a control-plane deploy or a short network blip pass without raising anything.",
    range: { min: 15, max: 1440 },
  },
  {
    name: 'operations.deploymentSilenceFlapHours',
    key: 'deploymentSilenceFlapHours',
    defaultValue: 6,
    description:
      'Hours after raising one silence before SAM raises another for the same deployment server, so a server that keeps dropping out and coming back is not reported over and over.',
    range: { min: 1, max: 168 },
  },
  {
    name: 'operations.deploymentSilenceScanCap',
    key: 'deploymentSilenceScanCap',
    defaultValue: 25,
    description:
      'Most silent deployment servers one sweep looks at, longest silent first. The sweep logs how many it left for later.',
    range: { min: 1, max: 200 },
  },
  {
    name: 'operations.deploymentSilenceRaisesPerTick',
    key: 'deploymentSilenceRaisesPerTick',
    defaultValue: 2,
    description:
      'Most deployment-server silences one sweep raises; the rest wait for the next sweep. Closing items for servers that reported again is capped at four times this.',
    range: { min: 1, max: 20 },
  },
  {
    name: 'operations.deploymentSilenceDeliveryRetries',
    key: 'deploymentSilenceDeliveryRetries',
    defaultValue: 3,
    description:
      "Times SAM tries again to file the owner's item or the operator's warning for a silent deployment server when the first attempt did not land, spaced by the silence wait and sharing the per-sweep raise cap. 0 turns retries off.",
    range: { min: 0, max: 10 },
  },
  {
    name: 'operations.opsListMaxRows',
    key: 'listMaxRows',
    defaultValue: 100,
    description: 'Most nodes, workspaces or errors one Operations list returns.',
    range: { min: 1, max: 500 },
  },
  {
    name: 'operations.opsTextFieldMaxLength',
    key: 'textFieldMaxLength',
    defaultValue: 2_000,
    description:
      'Characters of one free-text field (an error message, a log context) an Operations tool returns.',
    range: { min: 100, max: 20_000 },
  },
] as const;

export type FleetOpsSettingName = (typeof FLEET_OPS_SETTINGS)[number]['name'];
export type FleetOpsSettingKey = (typeof FLEET_OPS_SETTINGS)[number]['key'];
export type FleetOpsSettings = Record<FleetOpsSettingKey, number>;

/** Defaults keyed for tests and for callers that must not fail when settings are unreadable. */
export const FLEET_OPS_DEFAULTS: FleetOpsSettings = Object.freeze(
  Object.fromEntries(FLEET_OPS_SETTINGS.map((s) => [s.key, s.defaultValue]))
) as FleetOpsSettings;
