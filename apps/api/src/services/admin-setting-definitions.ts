import type { DeploymentPublishJobSettingName } from '@simple-agent-manager/app-deployment';
import type {
  InsightsAgentSettingName,
  InsightsCloudflareCostSettingName,
  InsightsInstallationSettingName,
  InsightsPageSettingName,
  InsightsReceiptSettingName,
  ProjectBriefSettingName,
} from '@simple-agent-manager/operations';

import type { Env } from '../env';
import type { AppRouteDnsSettingName } from './admin-settings-app-route-dns-definitions';
import type { ApprovedCommandSettingName } from './admin-settings-approved-commands-definitions';
import type { DeploymentNodeExistenceSettingName } from './admin-settings-deployment-node-existence-definitions';
import type { DevcontainerCacheSettingName } from './admin-settings-devcontainer-cache-definitions';
import { type GcpCatalogSettingName } from './admin-settings-gcp-catalog-definitions';
import { type InfomaniakSettingName } from './admin-settings-infomaniak-definitions';
import { type InstructionBudgetSettingName } from './admin-settings-instructions-definitions';
import type { LibrarySettingName } from './admin-settings-library-definitions';
import type { MachineSettingName } from './admin-settings-machine-definitions';
import type { NodeTunnelSettingName } from './admin-settings-node-tunnel-definitions';
import type { OrchestratorSettingName } from './admin-settings-orchestrator-definitions';
import { type OutboundSettingName } from './admin-settings-outbound-definitions';
import type { SessionSnapshotSettingName } from './admin-settings-session-snapshot-definitions';
import type { TaskRunnerPlacementSettingName } from './admin-settings-task-runner-placement-definitions';
import type { TwoFactorSettingName } from './admin-settings-two-factor-definitions';
import type { VmDockerSettingName } from './admin-settings-vm-docker-definitions';
import { type AgentEmailSettingName } from './agent-email/setting-definitions';
import { type AgentModelSettingKey } from './agent-models/settings-definition';
import type { AgentRestartSettingName } from './agent-restart-settings';
import type { AiProxySettingName } from './ai-proxy-settings';
import type { RepositorySettingName } from './artifacts/settings';
import { type ConnectorReadSettingName } from './connector-read-settings-definition';
import {
  CONNECTOR_DEFAULTS,
  type ConnectorSettingKey,
  validateConnectorSetting,
} from './connector-settings-definition';
import { type FleetOpsSettingName } from './fleet-ops/settings-definitions';
import { type InboxSettingName } from './inbox-settings-definition';
import { type LifecycleLatencySettingKey } from './lifecycle-latency/defaults';
import type { LlmEndpointSettingName } from './llm-endpoint-settings';
import { type OperationsTelemetrySettingName } from './operations-telemetry-defaults';
import { type RuntimeSecretRequestSettingName } from './runtime-secret-request-settings-definition';
import type { KeptSaveSettingName } from './session-kept-save-settings';
import { type WORKFLOW_DEFAULTS } from './workflow-defaults';

export type AdminSettingValue = boolean | number | string | readonly string[] | null;

export type AdminSettingType = 'boolean' | 'integer' | 'string' | 'string-list' | 'enum';

export type AdminSettingName =
  | AgentRestartSettingName
  | KeptSaveSettingName
  | 'operations.providerOrphanListMaxAttempts'
  | 'operations.githubWebhookD1Attempts'
  | 'operations.githubWebhookD1RetryWindowMs'
  | ApprovedCommandSettingName
  | LibrarySettingName
  | 'security.accountLinkProofTtlSeconds'
  | TwoFactorSettingName
  | LlmEndpointSettingName
  | AiProxySettingName
  | DeploymentPublishJobSettingName
  | 'credentialSetup.cleanupRecoveryStepTimeoutMs'
  | 'credentialSetup.cleanupRecoveryMaxAttempts'
  | 'deployments.publishCallbackMaxBodyBytes'
  | 'events.skipUnsubscribedGitHubCi'
  | 'chat.messageMergingEnabled'
  | 'chat.toolCallMergingEnabled'
  | 'chat.messageMergeMaxRowBytes'
  | 'chat.messageMergeRecentIds'
  | 'chat.idleCleanupExtendIntervalMs'
  | 'chat.instantSamToolsLocalAddressEnabled'
  | 'insights.runUsageMaxRowsPerSession'
  | `workflow.${keyof typeof WORKFLOW_DEFAULTS}`
  | `lifecycleLatency.${LifecycleLatencySettingKey}`
  | `aiModels.${AgentModelSettingKey}`
  | `connector.${ConnectorSettingKey}`
  | ConnectorReadSettingName
  | InboxSettingName
  | InsightsReceiptSettingName
  | InsightsPageSettingName
  | InsightsInstallationSettingName
  | InsightsCloudflareCostSettingName
  | ProjectBriefSettingName
  | InsightsAgentSettingName
  | RuntimeSecretRequestSettingName
  | AgentEmailSettingName
  | FleetOpsSettingName
  | NodeTunnelSettingName
  | MachineSettingName
  | SessionSnapshotSettingName
  | DevcontainerCacheSettingName
  | VmDockerSettingName
  | AppRouteDnsSettingName
  | DeploymentNodeExistenceSettingName
  | OrchestratorSettingName
  | TaskRunnerPlacementSettingName
  | GcpCatalogSettingName
  | InfomaniakSettingName
  | InstructionBudgetSettingName
  | OperationsTelemetrySettingName
  | RepositorySettingName
  | OutboundSettingName
  | 'operations.projectDataRowUsageIntervalMs'
  | 'operations.memoryPredictionShadowEnabled'
  | 'chat.profileUsageWindowDays'
  | 'nodes.usageWindowMinutes'
  | 'nodes.usageChunkLookbackMinutes'
  | 'nodes.usageMaxHistoryWorkspaces'
  | 'nodes.usageMaxWorkspaces'
  | 'nodes.usageMaxChunksPerWorkspace'
  | 'chat.profilePinCandidateLimit'
  | 'collaboration.ideaUpdateBodyMaxLength'
  | 'collaboration.ideaUpdateQuoteMaxLength'
  | 'collaboration.ideaUpdatePageSize'
  | 'collaboration.ideaAgentNoteMinIntervalSeconds'
  | 'collaboration.commentContextMaxRows'
  | 'collaboration.commentContextMessages'
  | 'collaboration.commentMentionsMax'
  | 'collaboration.commentNotificationWindowSeconds'
  | 'collaboration.sessionAccessMaxGrants'
  | 'integration.github.clientId'
  | 'integration.github.clientSecret'
  | 'integration.google.clientId'
  | 'integration.google.clientSecret'
  | 'integration.googleInfrastructure.clientId'
  | 'integration.googleInfrastructure.clientSecret'
  | 'integration.gitlab.host'
  | 'integration.gitlab.clientId'
  | 'integration.gitlab.clientSecret'
  | 'operations.workloadIdentityTokenTtlSeconds'
  | 'operations.provisioningAttemptsPerProviderTier'
  | 'operations.workspacePlacementMaxRejections'
  | 'operations.workspacePlacementBacklogConflictRetries'
  | 'operations.workspaceBuildQueueTimeoutMinutes'
  | 'operations.nodeCleanupBlockedRetirementMs'
  | 'operations.nodeProviderDeletionRequestTimeoutMs'
  | 'operations.nodeProviderDeletionConfirmMaxMs'
  | 'operations.nodeProvisioningAttemptDeadlineMs'
  | 'operations.instantUnloadDelayMs'
  | 'operations.nodeLifetimeForceSleepAfterMs'
  | 'operations.mcpTokenExchangeReplayWindowSeconds'
  | 'operations.mcpTokenRenewalLeadSeconds'
  | 'operations.mcpTokenRenewalLimitPerHour'
  | 'operations.mcpTokenRenewalMinAgeSeconds'
  | 'operations.sessionStaleTurnNoWorkMinutes'
  | 'operations.networkAuditRetentionDays'
  | 'operations.networkAuditMaxRows'
  | 'operations.projectDataArchiveMinStorageUsagePercent'
  | 'operations.projectDataArchiveStorageTelemetryMaxAgeHours'
  | 'operations.providerLimitResetWindowToleranceMs'
  | 'operations.nodeLifetimeAdmissionCutoffPercent'
  | 'operations.nodeCleanupRefusalWarnAfterMs'
  | 'operations.nodeCleanupOwnershipAlertIntervalMs'
  | 'operations.evictionRecoveryRetryBatchSize'
  | 'operations.evictionRecoveryRetryWallMs'
  | 'operations.evictionRecoveryRetryDelayMs'
  | 'operations.capacityPoolPublishBudgetMs'
  | 'operations.capacityPoolRefreshPassBudgetMs'
  | 'operations.capacityPoolRefreshRetryBaseMs'
  | 'operations.capacityPoolRefreshRetryMaxMs'
  | 'operations.capacityPoolRefreshDeadlineMs'
  | 'operations.capacityPoolRefreshLeaseMs'
  | 'operations.capacityPoolRefreshFailureCooldownMs'
  | 'operations.deadWakeReconcileBatchSize'
  | 'operations.resourceLinkTouchIntervalMs'
  | 'operations.resourceLinkWeakPerTarget'
  | 'operations.resourceLinkWeakCleanupBatchSize'
  | 'operations.resourceLinkProjectCap'
  | 'operations.resourceLinkListCap'
  | 'operations.resourceLinkBatchTargetLimit'
  | 'operations.resourceLinkBatchPerTargetCap'
  | 'operations.resourceLinkContextMaxLength'
  | 'operations.agentIdeaContextMaxLength'
  | 'operations.accountMapLinkProjectCap'
  | 'operations.accountMapIdeaCap'
  | 'operations.agentLinkedListCap'
  | 'operations.agentLinkedUpdatesCap'
  | 'operations.agentLinkedTextMaxLength'
  | 'operations.agentLinkedMaxBytes'
  | 'operations.agentIdeaContentPageLength'
  | 'operations.cronSweepsEnabled'
  | 'operations.doAlarmsEnabled'
  | 'operations.stalledTaskClassifierEnabled'
  | 'operations.samOperatorDisabled'
  | 'operations.operatorNodeDeletionAllowAgentSessions'
  | 'operations.debuggerTools'
  | 'operations.auditRetentionDays'
  | 'operations.samOperatorWatchLifetimeMs'
  | 'operations.samOperatorEventPageSize'
  | 'operations.samOperatorWorkRefreshMs'
  | 'operations.samOperatorWatchRetryLimit'
  | 'operations.samOperatorStreamFlushMs'
  | 'operations.samOperatorStreamHeartbeatMs'
  | 'operations.samOperatorStreamMaxSubscribers'
  | 'operations.githubTriggerQueueMaxPendingLimit'
  | 'operations.githubTriggerQueueTtlSecondsLimit'
  | 'operations.webhookQueueMaxPending'
  | 'operations.webhookQueueTtlSeconds'
  | 'operations.webhookSignatureToleranceSeconds'
  | 'operations.pullRequestRefreshCap'
  | 'operations.pullRequestRefreshTtlSeconds'
  | 'operations.pullRequestRefreshBudgetPerHour'
  | 'operations.pullRequestRefreshBackoffSeconds'
  | 'operations.pullRequestRefreshTimeoutMs'
  | 'operations.pullRequestCheckUpdateCap'
  | 'operations.pullRequestPendingCheckCap'
  | 'performance.providerCatalogTimeoutMs'
  | 'performance.githubRequestTimeoutMs'
  | 'performance.githubInstallationsDeadlineMs'
  | 'performance.userAccessTokenLockTimeoutMs'
  | 'performance.githubRefreshRateLimitCooldownMs'
  | 'performance.projectRecentTimeoutMs'
  | 'performance.externalReadTimeoutMs'
  | 'performance.configReadTimeoutMs'
  | 'operations.taskSubmitAuthorizationAttempts'
  | 'operations.taskSubmitAuthorizationRetryWindowMs'
  | 'performance.authReadAttempts';

export interface AdminSettingDefinition {
  readonly name: AdminSettingName;
  readonly type: AdminSettingType;
  readonly defaultValue: AdminSettingValue;
  readonly category:
    | 'OAuth'
    | 'Connector'
    | 'Operations'
    | 'Collaboration'
    | 'Chat'
    | 'AI models'
    | 'Email'
    | 'Security';
  readonly description: string;
  readonly secret: boolean;
  readonly risky: boolean;
  readonly legacyEnvironment?: keyof Env;
  /**
   * Converts the older variable when its unit differs from the setting's. The result is shown
   * as the value in use and is not held to the setting's range, because the consumer applies
   * the variable itself. Null means the variable is not usable.
   */
  readonly legacyEnvironmentValue?: (raw: string) => AdminSettingValue;
  readonly legacyKv?: 'cron' | 'alarms';
  readonly credential?: { readonly provider: string; readonly kind: string };
  readonly range?: { readonly min: number; readonly max: number };
  readonly choices?: readonly string[];
  /** Explicit fail-closed value for invalid overrides or unavailable storage; absent uses normal fallback. */
  readonly unavailableValue?: AdminSettingValue;
  readonly validate: (value: unknown) => boolean;
}

/** Minutes of CPU and memory history the Nodes page draws per machine and session (`GET /api/nodes/resource-usage`). */
export const DEFAULT_NODE_USAGE_WINDOW_MINUTES = 60;

/**
 * How far before the Nodes page window a resource-history chunk may start and still be read.
 * VM agents upload a chunk every 15 minutes by default, so 60 leaves room for slow uploads
 * while letting the chunk index bound the scan by time.
 */
export const DEFAULT_NODE_USAGE_CHUNK_LOOKBACK_MINUTES = 60;

/** Most workspaces whose history the Nodes page reads in one request; the rest are disclosed. */
export const DEFAULT_NODE_USAGE_MAX_HISTORY_WORKSPACES = 150;

/**
 * Most workspaces the Nodes page lists in one request. Workspaces on a person's own nodes are
 * not swept by the stopped-workspace TTL, so stopped rows accumulate; live ones come first and
 * the rest are disclosed.
 */
export const DEFAULT_NODE_USAGE_MAX_WORKSPACES = 500;

/**
 * Most history chunks read per workspace in one request, newest first. At the default 15-minute
 * chunks and a 60 + 60 minute window and lookback a workspace has 8; the cap only bites on an
 * agent that uploads far shorter chunks, and the page says so.
 */
export const DEFAULT_NODE_USAGE_MAX_CHUNKS_PER_WORKSPACE = 48;

/** Days of a person's own new chats that order their new-chat profile picker (idea 01M5EW9H86VD88S7E3WWA1D9X1). */
export const DEFAULT_PROFILE_USAGE_WINDOW_DAYS = 30;

/** Most profiles one person's "Use in profiles…" list returns; the response says when it cut. */
export const DEFAULT_PROFILE_PIN_CANDIDATE_LIMIT = 500;

/** Collaboration defaults (idea 01M59MYE4GY91BWTE8TZF1ZB5D); admins can change them at runtime. */
export const DEFAULT_SESSION_ACCESS_MAX_GRANTS = 10;

export const DEFAULT_COMMENT_MENTIONS_MAX = 10;

export const IDEA_UPDATE_DEFAULTS = Object.freeze({
  bodyMaxLength: 8_000,
  quoteMaxLength: 1_000,
  pageSize: 30,
  agentMinIntervalSeconds: 60,
});

/**
 * Messages shown each side of a commented message when a comment is read from the Comments
 * page. A message is what the chat displays: a run of streamed agent rows counts once.
 */
export const DEFAULT_COMMENT_CONTEXT_MESSAGES = 6;

/**
 * Stored rows read each side of a commented message for that view. An agent reply is stored as
 * one row per streamed chunk, so this bounds the read when messages are long.
 */
export const DEFAULT_COMMENT_CONTEXT_MAX_ROWS = 1_000;

// A fresh watch performs up to 13 D1 reads and 3 cold ProjectData RPCs.
// Keep one refresh at most 400 caller I/O operations, plus fixed alarm setup.
export const MAX_SAM_OPERATOR_EVENT_PAGE_SIZE = 25;

export const OPERATOR_DEFAULTS = Object.freeze({
  disabled: false,
  watchLifetimeMs: 86_400_000,
  eventPageSize: MAX_SAM_OPERATOR_EVENT_PAGE_SIZE,
  workRefreshMs: 30_000,
  watchRetryLimit: 3,
  // About 12 updates a second reads as smooth typing without a frame per token.
  streamFlushMs: 80,
  // Below common proxy idle timeouts, so a long tool call does not drop the live view.
  streamHeartbeatMs: 15_000,
  streamMaxSubscribers: 4,
});

export const connectorDescriptions: Record<ConnectorSettingKey, string> = {
  enabled: 'Allow authenticated external clients to use the SAM Connector.',
  writeEnabled: 'Allow external Connector clients to perform write operations.',
  clientRegistration: 'Choose open or allowlisted OAuth client registration.',
  allowedRedirectHosts: 'Allowed OAuth redirect hosts; loopback allows local clients.',
  accessTokenTtlSeconds: 'Connector access token lifetime in seconds.',
  refreshTokenTtlSeconds: 'Connector refresh token lifetime in seconds.',
  readRateLimitPerMinute: 'Maximum Connector reads per minute.',
  writeRateLimitPerMinute: 'Maximum Connector writes per minute.',
  maxStartsPerUserPerHour: 'Maximum Connector task starts per user per hour.',
  maxStartsPerUserPerDay: 'Maximum Connector task starts per user per day.',
};

export const connectorEnvironment: Record<ConnectorSettingKey, keyof Env> = {
  enabled: 'CONNECTOR_ENABLED',
  writeEnabled: 'CONNECTOR_WRITE_ENABLED',
  clientRegistration: 'CONNECTOR_CLIENT_REGISTRATION',
  allowedRedirectHosts: 'CONNECTOR_ALLOWED_REDIRECT_HOSTS',
  accessTokenTtlSeconds: 'CONNECTOR_ACCESS_TOKEN_TTL_SECONDS',
  refreshTokenTtlSeconds: 'CONNECTOR_REFRESH_TOKEN_TTL_SECONDS',
  readRateLimitPerMinute: 'CONNECTOR_READ_RATE_LIMIT_PER_MINUTE',
  writeRateLimitPerMinute: 'CONNECTOR_WRITE_RATE_LIMIT_PER_MINUTE',
  maxStartsPerUserPerHour: 'CONNECTOR_MAX_STARTS_PER_USER_PER_HOUR',
  maxStartsPerUserPerDay: 'CONNECTOR_MAX_STARTS_PER_USER_PER_DAY',
};

export function connectorDefinition(key: ConnectorSettingKey): AdminSettingDefinition {
  const value = CONNECTOR_DEFAULTS[key];
  let type: AdminSettingType = 'integer';
  if (key === 'clientRegistration') type = 'enum';
  else if (Array.isArray(value)) type = 'string-list';
  else if (typeof value === 'boolean') type = 'boolean';
  return {
    name: `connector.${key}`,
    type,
    // Reuse the shipped defaults; integration will move their ownership here without duplication.
    defaultValue: Array.isArray(value) ? Object.freeze([...value]) : value,
    // Invalid security controls must restrict access, not inherit permissive defaults.
    ...(type === 'boolean' ? { unavailableValue: false } : {}),
    ...(key === 'clientRegistration' ? { unavailableValue: 'allowlist' } : {}),
    ...(key === 'allowedRedirectHosts' ? { unavailableValue: Object.freeze([]) } : {}),
    category: 'Connector',
    description: connectorDescriptions[key],
    secret: false,
    risky: true,
    legacyEnvironment: connectorEnvironment[key],
    ...(type === 'integer'
      ? { range: { min: key.endsWith('TtlSeconds') ? 60 : 1, max: 2147483647 } }
      : {}),
    ...(type === 'enum' ? { choices: ['open', 'allowlist'] } : {}),
    validate: (input) => validateConnectorSetting(key, input),
  };
}

export function oauthDefinition(
  name: AdminSettingName,
  legacyEnvironment: keyof Env,
  description: string,
  credential?: AdminSettingDefinition['credential']
): AdminSettingDefinition {
  return {
    name,
    type: 'string',
    defaultValue: null,
    category: 'OAuth',
    description,
    secret: Boolean(credential),
    risky: true,
    legacyEnvironment,
    credential,
    validate: (value) => typeof value === 'string' && value.trim().length >= (credential ? 8 : 6),
  };
}

export function switchDefinition(
  name: AdminSettingName,
  defaultValue: boolean,
  category: AdminSettingDefinition['category'],
  description: string,
  legacy: Pick<AdminSettingDefinition, 'legacyEnvironment' | 'legacyKv' | 'unavailableValue'>
): AdminSettingDefinition {
  return {
    name,
    type: 'boolean',
    defaultValue,
    category,
    description,
    secret: false,
    risky: true,
    ...legacy,
    validate: (value) => typeof value === 'boolean',
  };
}

export function integerDefinition(
  name: AdminSettingName,
  defaultValue: number,
  category: AdminSettingDefinition['category'],
  description: string,
  range: { min: number; max: number }
): AdminSettingDefinition {
  return {
    name,
    type: 'integer',
    defaultValue,
    category,
    description,
    secret: false,
    risky: false,
    range,
    validate: (value) =>
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= range.min &&
      value <= range.max,
  };
}

export function choiceDefinition(
  name: AdminSettingName,
  defaultValue: string,
  choices: readonly string[],
  category: AdminSettingDefinition['category'],
  description: string
): AdminSettingDefinition {
  return {
    name,
    type: 'enum',
    defaultValue,
    category,
    description,
    secret: false,
    risky: true,
    choices,
    validate: (value) => typeof value === 'string' && choices.includes(value),
  };
}

export function validGitLabHost(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value.trim());
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
    return (
      (url.protocol === 'https:' || (url.protocol === 'http:' && local)) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/'
    );
  } catch {
    return false;
  }
}
