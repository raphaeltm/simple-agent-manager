import {
  DEFAULT_PROJECT_DATA_ARCHIVE_MIN_STORAGE_USAGE_PERCENT,
  DEFAULT_PROJECT_DATA_ARCHIVE_STORAGE_TELEMETRY_MAX_AGE_HOURS,
  MAX_PROJECT_DATA_ARCHIVE_STORAGE_TELEMETRY_MAX_AGE_HOURS,
} from '@simple-agent-manager/project-data/scheduled';
import {
  DEFAULT_PROVISIONING_ATTEMPTS_PER_PROVIDER_TIER,
  DEFAULT_WORKSPACE_BUILD_QUEUE_TIMEOUT_MINUTES,
  DEFAULT_WORKSPACE_PLACEMENT_BACKLOG_CONFLICT_RETRIES,
  DEFAULT_WORKSPACE_PLACEMENT_MAX_REJECTIONS,
} from '@simple-agent-manager/scheduler-core';
import {
  DEFAULT_CLEANUP_OWNERSHIP_ALERT_INTERVAL_MS,
  DEFAULT_CLEANUP_REFUSAL_WARN_AFTER_MS,
  DEFAULT_GITHUB_TRIGGER_QUEUE_MAX_PENDING_LIMIT,
  DEFAULT_GITHUB_TRIGGER_QUEUE_TTL_SECONDS_LIMIT,
  DEFAULT_MCP_TOKEN_EXCHANGE_REPLAY_WINDOW_SECONDS,
  DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS,
  DEFAULT_MCP_TOKEN_RENEWAL_LIMIT_PER_HOUR,
  DEFAULT_MCP_TOKEN_RENEWAL_MIN_AGE_SECONDS,
  DEFAULT_NODE_CLEANUP_BLOCKED_RETIREMENT_MS,
  DEFAULT_NODE_LIFETIME_ADMISSION_CUTOFF_PERCENT,
  DEFAULT_NODE_LIFETIME_FORCE_SLEEP_AFTER_MS,
  DEFAULT_NODE_PROVIDER_DELETION_CONFIRM_MAX_MS,
  DEFAULT_NODE_PROVIDER_DELETION_REQUEST_TIMEOUT_MS,
  DEFAULT_NODE_PROVISIONING_ATTEMPT_DEADLINE_MS,
  DEFAULT_RUN_USAGE_MAX_ROWS_PER_SESSION,
  DEFAULT_WEBHOOK_QUEUE_MAX_PENDING,
  DEFAULT_WEBHOOK_QUEUE_TTL_SECONDS,
  DEFAULT_WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  DEFAULT_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS,
  MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS,
  NODE_PROVISIONING_ATTEMPT_DEADLINE_MAX_MS,
  NODE_PROVISIONING_ATTEMPT_DEADLINE_MIN_MS,
} from '@simple-agent-manager/shared';

import { DEFAULT_IDEA_CONTENT_MAX_LENGTH } from '../lib/idea-content-limit';
import { DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS } from '../scheduled/provider-orphan-defaults';
import {
  type AdminSettingDefinition,
  connectorDefinition,
  integerDefinition,
  oauthDefinition,
} from './admin-setting-definitions';
import { agentModelSettingDefinitions } from './agent-models/settings-definition';
import {
  DEFAULT_CAPACITY_POOL_REFRESH_DEADLINE_MS,
  DEFAULT_CAPACITY_POOL_REFRESH_FAILURE_COOLDOWN_MS,
  DEFAULT_CAPACITY_POOL_REFRESH_LEASE_MS,
  DEFAULT_CAPACITY_POOL_REFRESH_PASS_BUDGET_MS,
  DEFAULT_CAPACITY_POOL_REFRESH_RETRY_BASE_MS,
  DEFAULT_CAPACITY_POOL_REFRESH_RETRY_MAX_MS,
} from './capacity-pool-refresh-defaults';
import { CONNECTOR_DEFAULTS, type ConnectorSettingKey } from './connector-settings-definition';
import { DEFAULT_CAPACITY_POOL_CANDIDATE_PUBLISH_BUDGET_MS } from './default-capacity-pool-candidates-common';
import { ENV_KEYS, SECRET_KINDS, SETTING_KEYS } from './platform-config-store';
import { DEFAULT_SESSION_STALE_TURN_NO_WORK_MINUTES } from './session-idleness';
const DEFAULT_NETWORK_AUDIT_RETENTION_DAYS = 7;
const DEFAULT_NETWORK_AUDIT_MAX_ROWS = 64;
// Protocol ceiling shared with resourcehistory/audit.go. Even with 100 uploads
// and 253-byte hostnames the bulk read stays well below KV's 25 MiB limit.
export const NETWORK_AUDIT_ROW_CEILING = 128;

export const CORE_SETTINGS: AdminSettingDefinition[] = [
  integerDefinition(
    'operations.networkAuditMaxRows',
    DEFAULT_NETWORK_AUDIT_MAX_ROWS,
    'Operations',
    'Maximum recent destinations and preview sources per list. Applies to reports and new uploads. Collectors receive the setting on agent launch.',
    { min: 1, max: NETWORK_AUDIT_ROW_CEILING }
  ),
  integerDefinition(
    'operations.networkAuditRetentionDays',
    DEFAULT_NETWORK_AUDIT_RETENTION_DAYS,
    'Operations',
    'Days to show network observations for each project. Shortening this window hides older uploads and shortens expiry for new uploads. Existing records keep their original expiry of at most seven days.',
    { min: 1, max: 7 }
  ),
  {
    ...integerDefinition(
      'insights.runUsageMaxRowsPerSession',
      DEFAULT_RUN_USAGE_MAX_ROWS_PER_SESSION,
      'Operations',
      'Lifetime bound on new harness usage rows per chat across epochs, models and credentials. Existing counters remain updatable; history is never deleted.',
      { min: 1, max: 10000 }
    ),
    // Refuse new keys if policy cannot be resolved; existing counters still update.
    unavailableValue: 0,
  },
  integerDefinition(
    'operations.nodeCleanupRefusalWarnAfterMs',
    DEFAULT_CLEANUP_REFUSAL_WARN_AFTER_MS,
    'Operations',
    'Cleanup refusal warning and retry interval in milliseconds.',
    { min: 1, max: 86400000 }
  ),
  integerDefinition(
    'operations.nodeCleanupOwnershipAlertIntervalMs',
    DEFAULT_CLEANUP_OWNERSHIP_ALERT_INTERVAL_MS,
    'Operations',
    'Minimum interval between ownership alerts for the same blocked node in milliseconds.',
    { min: 1, max: 604800000 }
  ),
  integerDefinition(
    'operations.providerOrphanListMaxAttempts',
    DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS,
    'Operations',
    'Inventory read attempts per cloud account during orphan reconciliation. 1 defers transient failures to the next tick; 2 allows one immediate replay within the existing request and sweep deadlines. Mutations are never replayed.',
    { min: 1, max: DEFAULT_PROVIDER_ORPHAN_LIST_MAX_ATTEMPTS }
  ),
  integerDefinition(
    'operations.nodeCleanupBlockedRetirementMs',
    DEFAULT_NODE_CLEANUP_BLOCKED_RETIREMENT_MS,
    'Operations',
    'Maximum continuous node cleanup refusal in milliseconds before automatic VM retirement or ownership alert.',
    { min: 1, max: 86400000 }
  ),
  integerDefinition(
    'operations.nodeProviderDeletionRequestTimeoutMs',
    DEFAULT_NODE_PROVIDER_DELETION_REQUEST_TIMEOUT_MS,
    'Operations',
    'Time budget in milliseconds for one cleanup attempt that starts a provider VM deletion without waiting for it (log capture, provider auth, ownership re-read, lookup and the delete request).',
    { min: 1000, max: 60000 }
  ),
  integerDefinition(
    'operations.nodeProviderDeletionConfirmMaxMs',
    DEFAULT_NODE_PROVIDER_DELETION_CONFIRM_MAX_MS,
    'Operations',
    'How long in milliseconds a started provider VM deletion may stay unconfirmed before the node is reported blocked and an operator alert is raised.',
    { min: 60000, max: 86400000 }
  ),
  integerDefinition(
    'operations.nodeProvisioningAttemptDeadlineMs',
    DEFAULT_NODE_PROVISIONING_ATTEMPT_DEADLINE_MS,
    'Operations',
    'Milliseconds one durable node-provisioning attempt may spend before its provider create starts and on the node DNS record afterwards; past it the attempt is cut and the next attempt (NODE_PROVISIONING_RETRY_INTERVAL_MS, 30 s by default) resumes it. A create that has started is never cut or repeated: the next attempt adopts the VM. 5000 restores the behaviour from before this setting.',
    {
      min: NODE_PROVISIONING_ATTEMPT_DEADLINE_MIN_MS,
      max: NODE_PROVISIONING_ATTEMPT_DEADLINE_MAX_MS,
    }
  ),
  integerDefinition(
    'operations.nodeLifetimeForceSleepAfterMs',
    DEFAULT_NODE_LIFETIME_FORCE_SLEEP_AFTER_MS,
    'Operations',
    'Leeway in milliseconds after a node reaches its absolute lifetime before any session whose agent turn is still running is stopped and force-slept.',
    { min: 1, max: 86400000 }
  ),
  integerDefinition(
    'operations.mcpTokenExchangeReplayWindowSeconds',
    DEFAULT_MCP_TOKEN_EXCHANGE_REPLAY_WINDOW_SECONDS,
    'Operations',
    'Seconds a replaced SAM MCP token keeps naming its replacement after a workspace restart or rebuild. A VM agent that repeats the exchange within this window, because the first answer was lost, receives the same replacement instead of a refusal. The replaced token authorizes no tool call during the window.',
    { min: 60, max: 3600 }
  ),
  integerDefinition(
    'operations.mcpTokenRenewalLeadSeconds',
    DEFAULT_MCP_TOKEN_RENEWAL_LEAD_SECONDS,
    'Operations',
    'Seconds before a SAM MCP token reaches its hard lifetime (24 hours by default) at which the VM agent may renew it. The agent installs the new token when the session is next idle, so a long lead leaves room for a long agent turn to finish. A token is never renewed before the minimum age below. Instant workspaces and own Macs do not renew.',
    { min: 300, max: 86340 }
  ),
  integerDefinition(
    'operations.mcpTokenRenewalLimitPerHour',
    DEFAULT_MCP_TOKEN_RENEWAL_LIMIT_PER_HOUR,
    'Operations',
    'Renewal requests one workspace may make per hour for its SAM MCP tokens. Requests past the limit are refused with 429 until the hour ends.',
    { min: 1, max: 3600 }
  ),
  integerDefinition(
    'operations.mcpTokenRenewalMinAgeSeconds',
    DEFAULT_MCP_TOKEN_RENEWAL_MIN_AGE_SECONDS,
    'Operations',
    'Seconds a SAM MCP token must exist before the VM agent may renew it, whatever the lead. Each renewal adds a token to its chain and restarts an idle agent that holds the token itself (agents on the local SAM tools address are not restarted), so this bounds both when the lead is close to the hard lifetime.',
    { min: 300, max: 43200 }
  ),
  integerDefinition(
    'operations.sessionStaleTurnNoWorkMinutes',
    DEFAULT_SESSION_STALE_TURN_NO_WORK_MINUTES,
    'Operations',
    'Minutes an open agent turn may go with no new message and no background-work progress before it no longer keeps its session awake, so the session can sleep. Applies to sessions whose task is still running. 0 turns the bound off.',
    { min: 0, max: 10080 }
  ),
  integerDefinition(
    'operations.projectDataArchiveMinStorageUsagePercent',
    DEFAULT_PROJECT_DATA_ARCHIVE_MIN_STORAGE_USAGE_PERCENT,
    'Operations',
    "Percent of its storage limit a project's chat store must reach before the automatic archive sweep moves its ended chats to archive storage. Archiving costs billed row writes and only frees room in that store, so projects below this are left alone. 0 archives every project.",
    { min: 0, max: 100 }
  ),
  integerDefinition(
    'operations.projectDataArchiveStorageTelemetryMaxAgeHours',
    DEFAULT_PROJECT_DATA_ARCHIVE_STORAGE_TELEMETRY_MAX_AGE_HOURS,
    'Operations',
    'Hours after which a project storage measurement is too old to hold the archive sweep back. A project with no measurement, or only an older one, is archived as if it were under pressure.',
    { min: 1, max: MAX_PROJECT_DATA_ARCHIVE_STORAGE_TELEMETRY_MAX_AGE_HOURS }
  ),
  integerDefinition(
    'operations.nodeLifetimeAdmissionCutoffPercent',
    DEFAULT_NODE_LIFETIME_ADMISSION_CUTOFF_PERCENT,
    'Operations',
    'Percent of the absolute node lifetime, at its end, during which a node takes no new workspace placements. 0 disables the cutoff.',
    { min: 0, max: 99 }
  ),

  integerDefinition(
    'operations.evictionRecoveryRetryBatchSize',
    5,
    'Operations',
    'Failed eviction wakes selected per scheduled sweep.',
    { min: 1, max: 100 }
  ),
  integerDefinition(
    'operations.evictionRecoveryRetryWallMs',
    10000,
    'Operations',
    'Time budget in milliseconds before starting another failed eviction wake; an in-flight durable wake may finish afterward.',
    { min: 1, max: 30000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshPassBudgetMs',
    DEFAULT_CAPACITY_POOL_REFRESH_PASS_BUDGET_MS,
    'Operations',
    'Shared wall time for catalog work across all sources and scopes per pass.',
    { min: 1, max: 120000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshRetryBaseMs',
    DEFAULT_CAPACITY_POOL_REFRESH_RETRY_BASE_MS,
    'Operations',
    'Initial delay for unfinished catalog publication; cron also reconciles missed continuations.',
    { min: 1, max: 300000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshRetryMaxMs',
    DEFAULT_CAPACITY_POOL_REFRESH_RETRY_MAX_MS,
    'Operations',
    'Maximum backoff delay for unfinished catalog publication.',
    { min: 1, max: 900000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshDeadlineMs',
    DEFAULT_CAPACITY_POOL_REFRESH_DEADLINE_MS,
    'Operations',
    'Maximum elapsed time for one catalog refresh before an actionable error retains the committed catalog.',
    { min: 1, max: 86400000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshLeaseMs',
    DEFAULT_CAPACITY_POOL_REFRESH_LEASE_MS,
    'Operations',
    'Crash-recovery lease for a claimed catalog continuation or discovery sweep.',
    { min: 1, max: 900000 }
  ),
  integerDefinition(
    'operations.capacityPoolRefreshFailureCooldownMs',
    DEFAULT_CAPACITY_POOL_REFRESH_FAILURE_COOLDOWN_MS,
    'Operations',
    'Minimum cooldown before daily discovery may restart a failed catalog recovery episode.',
    { min: 60000, max: 604800000 }
  ),
  integerDefinition(
    'operations.capacityPoolPublishBudgetMs',
    DEFAULT_CAPACITY_POOL_CANDIDATE_PUBLISH_BUDGET_MS,
    'Operations',
    'Time budget in milliseconds for writing a changed compute pool catalog in one refresh. SAM keeps writing batches until the catalog is complete or this time is used, then resumes on the next refresh. Established pools retain their committed catalog while replacements are staged. 0 writes one batch per refresh.',
    { min: 0, max: 120000 }
  ),
  integerDefinition(
    'operations.evictionRecoveryRetryDelayMs',
    60000,
    'Operations',
    'Minimum interval in milliseconds between failed eviction wake attempts and preclaim deferrals. Automatic attempts do not decay their budget.',
    { min: 1, max: 86400000 }
  ),
  integerDefinition(
    'operations.deadWakeReconcileBatchSize',
    10,
    'Operations',
    'Dead VM wake claims the scheduled sweep ends per run. A wake is dead when its claim is older than the wake lease and its task is no longer waking; the chat then shows the wake as failed and can be woken again.',
    { min: 1, max: 50 }
  ),
  integerDefinition(
    'operations.githubTriggerQueueMaxPendingLimit',
    DEFAULT_GITHUB_TRIGGER_QUEUE_MAX_PENDING_LIMIT,
    'Operations',
    'Most pending events allowed when someone creates a GitHub trigger or changes its queue limit. Saved automations and waiting events keep their settings.',
    { min: 1, max: Number.MAX_SAFE_INTEGER }
  ),
  integerDefinition(
    'operations.githubTriggerQueueTtlSecondsLimit',
    DEFAULT_GITHUB_TRIGGER_QUEUE_TTL_SECONDS_LIMIT,
    'Operations',
    `Longest wait allowed for a GitHub trigger, in seconds (default: ${DEFAULT_GITHUB_TRIGGER_QUEUE_TTL_SECONDS_LIMIT / 86400} days). Applies when someone creates a GitHub trigger or changes its maximum wait. Saved automations and waiting events keep their settings.`,
    { min: 1, max: Number.MAX_SAFE_INTEGER }
  ),
  integerDefinition(
    'operations.webhookQueueMaxPending',
    DEFAULT_WEBHOOK_QUEUE_MAX_PENDING,
    'Operations',
    'Most events a signed webhook automation (Slack, HMAC) can hold while its runs are busy. A call that arrives when the line is full is refused with 429 so the sender can retry.',
    { min: 1, max: 1000 }
  ),
  integerDefinition(
    'operations.webhookQueueTtlSeconds',
    DEFAULT_WEBHOOK_QUEUE_TTL_SECONDS,
    'Operations',
    `Longest a signed webhook event waits for a free run before it is dropped, in seconds (default: ${DEFAULT_WEBHOOK_QUEUE_TTL_SECONDS / 3600} hours). Applies to events received after the change.`,
    { min: 60, max: 30 * 86400 }
  ),
  integerDefinition(
    'operations.webhookSignatureToleranceSeconds',
    DEFAULT_WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
    'Operations',
    "How far a signed webhook timestamp may differ from SAM's clock before the call is refused as stale, in seconds. Slack recommends 300.",
    { min: 30, max: 3600 }
  ),
  integerDefinition(
    'operations.resourceLinkTouchIntervalMs',
    300000,
    'Operations',
    'Minimum interval before a repeated automatic relationship is touched.',
    { min: 0, max: 86400000 }
  ),
  integerDefinition(
    'operations.resourceLinkWeakPerTarget',
    100,
    'Operations',
    'Maximum automatic read/view relationships per target.',
    { min: 1, max: 10000 }
  ),
  integerDefinition(
    'operations.resourceLinkWeakCleanupBatchSize',
    100,
    'Operations',
    'Maximum excess weak relationships removed during one link write.',
    { min: 1, max: 1000 }
  ),
  integerDefinition(
    'operations.resourceLinkProjectCap',
    100000,
    'Operations',
    'Project link count above which new weak relationships are skipped.',
    { min: 100, max: 10000000 }
  ),
  integerDefinition(
    'operations.resourceLinkListCap',
    50,
    'Operations',
    'Maximum items in each linked work read list.',
    { min: 1, max: 500 }
  ),
  integerDefinition(
    'operations.resourceLinkBatchTargetLimit',
    100,
    'Operations',
    'Maximum target ids per batched linked work lookup.',
    { min: 1, max: 500 }
  ),
  integerDefinition(
    'operations.resourceLinkBatchPerTargetCap',
    50,
    'Operations',
    'Maximum session links returned for each target in a batched lookup.',
    { min: 1, max: 100 }
  ),
  integerDefinition(
    'operations.resourceLinkContextMaxLength',
    500,
    'Operations',
    'Maximum length of an explicit relationship note.',
    { min: 1, max: 5000 }
  ),
  integerDefinition(
    'operations.agentIdeaContextMaxLength',
    20000,
    'Operations',
    'Maximum characters of a linked idea included in an agent session bootstrap.',
    { min: 500, max: 200000 }
  ),
  integerDefinition(
    'operations.accountMapLinkProjectCap',
    10,
    'Operations',
    'Maximum recent projects checked for idea links on the Account Map.',
    { min: 1, max: 10 }
  ),
  integerDefinition(
    'operations.accountMapIdeaCap',
    100,
    'Operations',
    'Maximum recent idea candidates checked for Account Map chat links.',
    { min: 1, max: 100 }
  ),
  integerDefinition(
    'operations.agentLinkedListCap',
    12,
    'Operations',
    'Maximum related items per list in agent context.',
    { min: 1, max: 50 }
  ),
  integerDefinition(
    'operations.agentLinkedUpdatesCap',
    5,
    'Operations',
    'Maximum recent idea notes in agent context.',
    { min: 1, max: 50 }
  ),
  integerDefinition(
    'operations.agentLinkedTextMaxLength',
    300,
    'Operations',
    'Maximum characters per related item text field sent to agents.',
    { min: 50, max: 2000 }
  ),
  integerDefinition(
    'operations.agentLinkedMaxBytes',
    24000,
    'Operations',
    'Maximum serialized bytes of related context returned to an agent.',
    { min: 2000, max: 36000 }
  ),
  integerDefinition(
    'operations.agentIdeaContentPageLength',
    DEFAULT_IDEA_CONTENT_MAX_LENGTH,
    'Operations',
    'Maximum idea content characters in one agent get_idea response.',
    { min: 1000, max: DEFAULT_IDEA_CONTENT_MAX_LENGTH }
  ),
  integerDefinition(
    'operations.workloadIdentityTokenTtlSeconds',
    DEFAULT_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS,
    'Operations',
    'External workload identity token lifetime in seconds. Changes apply to newly issued tokens.',
    { min: 1, max: MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS }
  ),
  integerDefinition(
    'operations.provisioningAttemptsPerProviderTier',
    DEFAULT_PROVISIONING_ATTEMPTS_PER_PROVIDER_TIER,
    'Operations',
    "Most offerings one task tries from a single provider source before moving to the pool's next-ranked provider (or giving up), under the fallback-chain exhaustion policy.",
    { min: 1, max: 50 }
  ),
  integerDefinition(
    'operations.workspacePlacementMaxRejections',
    DEFAULT_WORKSPACE_PLACEMENT_MAX_REJECTIONS,
    'Operations',
    'Consecutive final workspace reservation refusals per placement episode. An owned provisioned node gets one fallback to normal placement; exhausting the budget again fails the run. A successful reservation or new wake resets the episode.',
    { min: 1, max: 20 }
  ),
  integerDefinition(
    'operations.workspacePlacementBacklogConflictRetries',
    DEFAULT_WORKSPACE_PLACEMENT_BACKLOG_CONFLICT_RETRIES,
    'Operations',
    'Times a task may reselect because the node it ranked first gained queued workspace builds before its reservation, counted until a reservation succeeds (capacity refusals neither add to nor reset the count). After this many, the task places on its next choice without that fairness check; capacity checks still apply. Conflicts never fail a task or provision a node.',
    { min: 1, max: 20 }
  ),
  integerDefinition(
    'operations.workspaceBuildQueueTimeoutMinutes',
    DEFAULT_WORKSPACE_BUILD_QUEUE_TIMEOUT_MINUTES,
    'Operations',
    "Minutes a full-profile workspace may wait for its node's build slot before it times out (lightweight setups skip the slot). Once its build starts, the build gets the full workspace-ready timeout from that moment, so queue time never shortens the build. Workspaces that do not report a build start (direct creates) stay on this budget for the whole start.",
    { min: 5, max: 1440 }
  ),
  ...Object.keys(CONNECTOR_DEFAULTS).map((key) => connectorDefinition(key as ConnectorSettingKey)),
  ...agentModelSettingDefinitions(),
  oauthDefinition(
    SETTING_KEYS.githubClientId,
    ENV_KEYS.githubClientId,
    'GitHub login OAuth client ID.'
  ),
  oauthDefinition(
    'integration.github.clientSecret',
    ENV_KEYS.githubClientSecret,
    'GitHub login OAuth client secret.',
    { provider: 'github', kind: SECRET_KINDS.githubClientSecret }
  ),
  oauthDefinition(
    SETTING_KEYS.googleClientId,
    ENV_KEYS.googleClientId,
    'Google login OAuth client ID; separate from infrastructure access.'
  ),
  oauthDefinition(
    'integration.google.clientSecret',
    ENV_KEYS.googleClientSecret,
    'Google login OAuth client secret.',
    { provider: 'google', kind: SECRET_KINDS.googleClientSecret }
  ),
  oauthDefinition(
    SETTING_KEYS.googleInfrastructureClientId,
    ENV_KEYS.googleInfrastructureClientId,
    'Google infrastructure OAuth client ID; separate from login.'
  ),
  oauthDefinition(
    'integration.googleInfrastructure.clientSecret',
    ENV_KEYS.googleInfrastructureClientSecret,
    'Google infrastructure OAuth client secret.',
    { provider: 'google-infrastructure', kind: SECRET_KINDS.googleInfrastructureClientSecret }
  ),
  oauthDefinition(
    SETTING_KEYS.gitlabClientId,
    ENV_KEYS.gitlabClientId,
    'GitLab login OAuth client ID.'
  ),
  oauthDefinition(
    'integration.gitlab.clientSecret',
    ENV_KEYS.gitlabClientSecret,
    'GitLab login OAuth client secret.',
    { provider: 'gitlab', kind: SECRET_KINDS.gitlabClientSecret }
  ),
];
