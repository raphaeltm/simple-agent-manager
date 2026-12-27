/**
 * Barrel for the app's TanStack Query key factories and `queryOptions` builders.
 *
 * Split from the original single `lib/query-options.ts` once the migration of the
 * hand-rolled loaders pushed it past the 500-line ceiling in
 * `.claude/rules/18-file-size-limits.md`. Importers keep writing
 * `from '../lib/query-options'` and resolve here, so the split is invisible to
 * every call site.
 *
 * ## The one invariant every module here must hold
 *
 * Authenticated query keys are `['auth', queryScope, domain, operation, …]`, where
 * `queryScope` is `user?.id ?? ''` (see `AuthProvider`). This is not a stylistic
 * convention — `shouldDehydratePersistedQuery` in `lib/query-persist-config.ts`
 * parses the key **positionally** (`key[0]` must be `'auth'`, `key[1]` must equal
 * the currently authenticated scope, `key[2]/key[3]` are matched against the
 * persistence allowlist). A key that deviates from the shape silently becomes
 * unpersistable and loses its scope isolation.
 *
 * ## Adding a key does NOT make it persisted
 *
 * Persistence is opt-in through `PERSISTED_QUERY_OPERATIONS`; adding a query key
 * here is not enough to persist it. Most modules here remain on the
 * never-persist-without-security-review list in `tasks/backlog/2026-08-07-expand-
 * frontend-query-cache-and-persistence.md`: credentials and tokens, node/workspace
 * runtime detail, notifications, task/debug data, and chat-derived free text
 * (recent-chat topics, task titles). Read the endpoint's real response body before
 * proposing an allowlist entry — the response *type* can hide free-text fields, as
 * the `projects/detail` case documented in `query-persist-config.ts` shows.
 */

export { accountMapQueryKeys, accountMapQueryOptions } from './account-map';
export {
  accountQueryKeys,
  ccAttachmentsQueryOptions,
  ccConfigurationsQueryOptions,
  ccCredentialsQueryOptions,
  profilePinCandidatesQueryOptions,
  profilePinsQueryOptions,
  resolutionStatusQueryOptions,
  sessionAgentCredentialQueryOptions,
} from './accounts';
export { adminHealthCostQueryKeys, adminHealthCostQueryOptions } from './admin-health-cost';
export {
  adminProjectDataArchiveBreakersQueryOptions,
  adminProjectDataArchiveProblemMigrationsQueryOptions,
  adminProjectDataStorageQueryKeys,
  adminProjectDataStorageTelemetryQueryOptions,
} from './admin-project-data-storage';
export {
  adminProjectEventInspectorQueryOptions,
  adminProjectEventQueryKeys,
} from './admin-project-events';
export {
  adminAgentEmailQueryOptions,
  adminAgentEmailSetupQueryOptions,
  agentEmailConfigQueryOptions,
  agentEmailQueryKeys,
} from './agent-email';
export {
  AGENT_MODEL_CATALOG_STALE_TIME_MS,
  agentModelCatalogQueryOptions,
  agentModelQueryKeys,
  projectAgentModelSettingsQueryOptions,
} from './agent-models';
export {
  agentCatalogQueryOptions,
  agentCredentialsQueryOptions,
  agentProfilesQueryOptions,
  agentQueryKeys,
  agentSettingsQueryOptions,
  profilePickerQueryOptions,
  projectSkillsQueryOptions,
} from './agents';
export {
  approvedCommandsQueryKeys,
  approvedCommandsQueryOptions,
  hasRunningCommand,
  isApprovedCommandsMissing,
  isApprovedCommandsView,
} from './approved-commands';
export {
  automationQueryKeys,
  type BoundedList,
  type ChannelCatalog,
  channelHistoryQueryOptions,
  channelsQueryOptions,
  isDirectChannel,
  recentRunsQueryOptions,
  runPagesQueryOptions,
  scheduleDetailQueryOptions,
  schedulesQueryOptions,
  subscriptionDeliveriesQueryOptions,
  subscriptionsQueryOptions,
  triggerDetailQueryOptions,
  watchDetailQueryOptions,
  watchesQueryOptions,
  webhookDeliveriesQueryOptions,
} from './automation';
export { capacityPoolQueryKeys, projectDefaultCapacityPoolsQueryOptions } from './capacity-pools';
export {
  allChatsQueryOptions,
  chatAgentSessionIdQueryOptions,
  chatQueryKeys,
  chatSessionMessagesQueryOptions,
  type ChatSessionSummary,
  evictStaleTranscripts,
  projectChatSessionsQueryOptions,
  recentChatsQueryOptions,
  timelineActivityEventsQueryOptions,
  timelineUserMessagesQueryOptions,
} from './chats';
export { cachedCommandsQueryOptions, commandQueryKeys } from './commands';
export {
  applyMessageCommentRealtimeEventToQueryCache,
  libraryFileCommentQueryKeys,
  libraryFileCommentsQueryOptions,
  messageCommentQueryKeys,
  messageCommentsQueryOptions,
  projectCommentQueryKeys,
  projectCommentsQueryOptions,
  upsertLibraryFileCommentThread,
} from './comments';
export {
  CREDENTIAL_LIMITS_REFETCH_INTERVAL_MS,
  CREDENTIAL_LIMITS_STALE_TIME_MS,
  credentialLimitQueryKeys,
  myCredentialLimitsQueryOptions,
  projectCredentialLimitsQueryOptions,
} from './credential-limits';
export { credentialQueryKeys, credentialsQueryOptions } from './credentials';
export { deploymentQueryKeys } from './deployments';
export { githubInstallationsQueryOptions, githubQueryKeys } from './github';
export {
  ideaDetailQueryOptions,
  ideaQueryKeys,
  ideasListQueryOptions,
  ideaUpdatesQueryOptions,
} from './ideas';
export {
  inboxConversationQueryOptions,
  inboxCountQueryOptions,
  inboxItemQueryOptions,
  inboxListQueryOptions,
  inboxQueryKeys,
} from './inbox';
export {
  nodeListQueryOptions,
  nodeQueryKeys,
  nodeResourceUsageQueryOptions,
  providerCatalogQueryOptions,
  workspaceListQueryOptions,
  workspacePortsQueryOptions,
  workspaceQueryKeys,
} from './infrastructure';
export {
  insightsQueryKeys,
  projectAccountsQueryOptions,
  projectFlowQueryOptions,
  projectPeopleQueryOptions,
  projectSetupsQueryOptions,
} from './insights';
export {
  libraryFileQueryOptions,
  type LibraryIndexQueryData,
  libraryIndexQueryOptions,
  libraryQueryKeys,
} from './library';
export {
  ideaLinksQueryOptions,
  libraryFileLinksQueryOptions,
  linkedWorkQueryKeys,
  sessionLinksQueryOptions,
} from './links';
export { machineQueryKeys, machinesQueryOptions } from './machines';
export { mcpConnectionQueryKeys, mcpConnectionsQueryOptions } from './mcp-connections';
export {
  notificationPreferencesQueryOptions,
  notificationQueryKeys,
  type NotificationsListQueryData,
  notificationsListQueryOptions,
  timelineProgressNotificationsQueryOptions,
} from './notifications';
export {
  platformCapabilitiesQueryKeys,
  platformCapabilitiesQueryOptions,
} from './platform-capabilities';
export { projectOverviewQueryKeys, projectOverviewQueryOptions } from './project-overview';
export {
  instantRuntimeEnabledQueryOptions,
  projectArtifactsEnabledQueryOptions,
  projectCredentialHealthQueryOptions,
  projectDetailQueryOptions,
  projectFromSavedCopy,
  projectListQueryOptions,
  projectQueryKeys,
  projectRuntimeConfigQueryOptions,
  savedProjectCopy,
  savedProjectCopyQueryOptions,
} from './projects';
export { reportIssueConfigQueryOptions, reportIssueQueryKeys } from './report-issue';
export { runReceiptQueryKeys, runReceiptQueryOptions } from './run-receipt';
export {
  activeTasksQueryOptions,
  taskDetailQueryOptions,
  taskEventsQueryOptions,
  taskQueryKeys,
  taskSessionsQueryOptions,
} from './tasks';
export { trialQueryKeys, trialStatusQueryOptions } from './trial';
export { triggerQueryKeys, triggersQueryOptions } from './triggers';
export { twoFactorQueryKeys, twoFactorStatusQueryOptions } from './two-factor';
export {
  recentWorkflowRunsQueryOptions,
  workflowQueryKeys,
  workflowRunPagesQueryOptions,
  workflowRunQueryOptions,
} from './workflows';
