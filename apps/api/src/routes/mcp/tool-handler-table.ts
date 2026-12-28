/**
 * Table of MCP tools whose call is a plain `(requestId, args, tokenData, env)` handler.
 * Tools that need the Hono context or a custom response live in the switch in `index.ts`.
 */
import type { Env } from '../../env';
import type { JsonRpcResponse, McpTokenData } from './_helpers';
import { handleReplyToEmail } from './agent-email-tools';
import { handleListAiModels, handleRunAiModel } from './agent-model-tools';
import { handleApprovedCommand } from './approved-command-tools';
import {
  handleCreateMessageCommentThread,
  handleGetMessageCommentThread,
  handleListMessageCommentThreads,
  handleReopenMessageCommentThread,
  handleReplyToMessageCommentThread,
  handleResolveMessageCommentThread,
} from './comment-tools';
import {
  handleBuildAndPublish,
  handleCancelPublish,
  handleGetPublishStatus,
} from './compose-publish-tools';
import {
  handleCreateDeploymentEnvironment,
  handleListDeploymentEnvironmentConfig,
  handleListDeploymentEnvironments,
  handleListDeploymentRoutes,
  handlePreviewDeploymentRoutes,
  handleReadDeploymentLogs,
  handleSetDeploymentEnvironmentConfig,
} from './deployment-tools';
import {
  handleCancelProjectEventSubscription,
  handleCreateProjectEventSubscription,
  handleGetProjectEventSubscription,
  handleListProjectEventSubscriptions,
} from './event-subscription-tools';
import { handleLinkToIdea, handleUnlinkFromIdea } from './idea-resource-link-tools';
import {
  handleCreateIdea,
  handleFindRelatedIdeas,
  handleGetIdea,
  handleGetLinkedContext,
  handleLinkIdea,
  handleListIdeas,
  handleListIdeaUpdates,
  handleListLinkedIdeas,
  handleSearchIdeas,
  handleUnlinkIdea,
  handleUpdateIdea,
} from './idea-tools';
import {
  handleInboxAsk,
  handleInboxAssign,
  handleInboxAttach,
  handleInboxCancelItem,
  handleInboxComment,
  handleInboxGetItem,
  handleInboxListItems,
  handleInboxResolve,
  handleInboxRespond,
  handleInboxResult,
  handleInboxReview,
  handleInboxUpdateItem,
} from './inbox-tools';
import {
  handleClaimIncident,
  handleGetIncident,
  handleListIncidentQueue,
  handleResolveIncident,
} from './incident-tools';
import { handleRequestHumanInput } from './instruction-tools';
import { handleRecoverSavedFiles } from './kept-save-tools';
import {
  handleAddKnowledge,
  handleConfirmKnowledge,
  handleFlagContradiction,
  handleGetKnowledge,
  handleGetProjectKnowledge,
  handleGetRelated,
  handleGetRelevantKnowledge,
  handleRelateKnowledge,
  handleRemoveKnowledge,
  handleSearchKnowledge,
  handleUpdateKnowledge,
} from './knowledge-tools';
import { handleDeleteLibraryFile, handleDeleteLibraryFiles } from './library-delete-tools';
import {
  handleCreateLibraryFileCommentThread,
  handleListLibraryFileCommentThreads,
} from './library-file-comment-tools';
import {
  handleDisplayFromLibrary,
  handleDownloadLibraryFile,
  handleListLibraryFiles,
  handleReplaceLibraryFile,
  handleUploadToLibrary,
} from './library-tools';
import { handleUpdateLibraryFile } from './library-update-tool';
import {
  handleAckMessage,
  handleGetPendingMessages,
  handleSendDurableMessage,
} from './mailbox-tools';
import {
  handleCreateMission,
  handleGetHandoff,
  handleGetMission,
  handleGetMissionState,
  handlePublishHandoff,
  handlePublishMissionState,
} from './mission-tools';
import { handleOpsGetAccessStatus } from './operations-tools';
import { handleOpsExecuteAction, handleOpsRequestAction } from './ops-action-tools';
import {
  handleOpsCaptureDebugPackage,
  handleOpsNodeContainers,
  handleOpsNodeEvents,
  handleOpsNodeLogs,
  handleOpsNodeSystemInfo,
  handleOpsWorkspaceAgentSessions,
} from './ops-node-tools';
import {
  handleOpsFindAnomalies,
  handleOpsGetNode,
  handleOpsGetSessionStory,
  handleOpsListNodes,
  handleOpsQueryWorkerLogs,
  handleOpsSearchErrors,
  handleOpsTimeline,
} from './ops-read-tools';
import { handleOpsGetNodeLogCapture, handleOpsWhyIsNodeAlive } from './ops-telemetry-tools';
import { handleSendMessageToSubtask, handleStopSubtask } from './orchestration-comms';
import {
  handleAddDependency,
  handleRemovePendingSubtask,
  handleRetrySubtask,
} from './orchestration-tools';
import {
  handleGetOrchestratorStatus,
  handleGetSchedulingQueue,
  handleOverrideTaskState,
} from './orchestrator-lifecycle-tools';
import {
  handleCancelMission as handleCancelMissionOrch,
  handlePauseMission as handlePauseMissionOrch,
  handleResumeMission as handleResumeMissionOrch,
} from './orchestrator-lifecycle-tools';
import {
  handleAddPolicy,
  handleGetPolicy,
  handleListPolicies,
  handleRemovePolicy,
  handleUpdatePolicy,
} from './policy-tools';
import {
  handleAddProfileEnvVar,
  handleCreateAgentProfile,
  handleDeleteAgentProfile,
  handleGetAgentProfile,
  handleListAgentProfiles,
  handleListProfileEnvVars,
  handleRemoveProfileEnvVar,
  handleUpdateAgentProfile,
} from './profile-tools';
import {
  handleListProjectEnvVars,
  handleRemoveProjectEnvVar,
  handleSetProjectEnvVar,
} from './project-env-tools';
import {
  handleAckEventDelivery,
  handleGetEvent,
  handleListSubscriptionEvents,
} from './project-event-tools';
import { handleProjectInsights } from './project-insights-tool';
import { handleListRuntimeEnv, handleRequestSecret } from './secret-request-tools';
import {
  handleGetArchivedToolPayloads,
  handleGetResourceHistory,
  handleGetSessionMessages,
  handleListSessions,
  handleSearchMessages,
  handleUpdateSessionTopic,
} from './session-tools';
import {
  handleCreateSkill,
  handleDeleteSkill,
  handleGetSkill,
  handleListSkills,
  handleUpdateSkill,
} from './skill-tools';
import {
  handleGetTaskDetails,
  handleListTasks,
  handleSearchTasks,
  handleUpdateTaskStatus,
} from './task-tools';
import { handleWaitForSubtasks } from './task-wait-tools';
import {
  handleCreateTrigger,
  handleDeleteTrigger,
  handleGetTrigger,
  handleListTriggers,
  handleUpdateTrigger,
} from './trigger-tools';
import { handleGetWorkflowRun, handleStartWorkflowRun } from './workflow-tools';
import { handleExposePort } from './workspace-tools';
import { handleListDispatchAccounts } from './workspace-tools-accounts';
import { handleGetCredentialLimits } from './workspace-tools-credential-limits';
import {
  handleGetPeerAgentOutput,
  handleListProjectAgents,
  handleReportEnvironmentIssue,
} from './workspace-tools-direct';

export type McpToolHandler = (
  requestId: string | number | null,
  args: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
) => Promise<JsonRpcResponse>;

/**
 * Operations-project debugger tools (`OPERATIONS_TOOLS`). Add one entry per tool here, next to
 * its definition in `tool-definitions-operations-tools.ts`. Each handler must call
 * `requireOperationsAccess` itself; this table and `tools/list` filtering are not the boundary.
 */
export const OPERATIONS_TOOL_HANDLERS: ReadonlyMap<string, McpToolHandler> = new Map<
  string,
  McpToolHandler
>([
  ['ops_get_access_status', handleOpsGetAccessStatus],
  ['ops_find_anomalies', handleOpsFindAnomalies],
  ['ops_list_nodes', handleOpsListNodes],
  ['ops_get_node', handleOpsGetNode],
  ['ops_get_session_story', handleOpsGetSessionStory],
  ['ops_timeline', handleOpsTimeline],
  ['ops_search_errors', handleOpsSearchErrors],
  ['ops_query_worker_logs', handleOpsQueryWorkerLogs],
  ['ops_node_logs', handleOpsNodeLogs],
  ['ops_node_system_info', handleOpsNodeSystemInfo],
  ['ops_node_events', handleOpsNodeEvents],
  ['ops_node_containers', handleOpsNodeContainers],
  ['ops_workspace_agent_sessions', handleOpsWorkspaceAgentSessions],
  ['ops_capture_debug_package', handleOpsCaptureDebugPackage],
  ['ops_why_is_node_alive', handleOpsWhyIsNodeAlive],
  ['ops_get_node_log_capture', handleOpsGetNodeLogCapture],
  ['ops_request_action', handleOpsRequestAction],
  ['ops_execute_action', handleOpsExecuteAction],
]);

export const MCP_TOOL_HANDLERS: ReadonlyMap<string, McpToolHandler> = new Map<
  string,
  McpToolHandler
>([
  ...OPERATIONS_TOOL_HANDLERS,
  ['list_project_env_vars', handleListProjectEnvVars],
  ['set_project_env_var', handleSetProjectEnvVar],
  ['remove_project_env_var', handleRemoveProjectEnvVar],
  ['create_project_event_subscription', handleCreateProjectEventSubscription],
  ['list_project_event_subscriptions', handleListProjectEventSubscriptions],
  ['get_project_event_subscription', handleGetProjectEventSubscription],
  ['cancel_project_event_subscription', handleCancelProjectEventSubscription],
  ['list_subscription_events', handleListSubscriptionEvents],
  ['list_message_comment_threads', handleListMessageCommentThreads],
  ['get_message_comment_thread', handleGetMessageCommentThread],
  ['create_message_comment_thread', handleCreateMessageCommentThread],
  ['reply_to_message_comment_thread', handleReplyToMessageCommentThread],
  ['resolve_message_comment_thread', handleResolveMessageCommentThread],
  ['reopen_message_comment_thread', handleReopenMessageCommentThread],
  ['list_library_file_comment_threads', handleListLibraryFileCommentThreads],
  ['create_library_file_comment_thread', handleCreateLibraryFileCommentThread],
  ['get_archived_tool_payloads', handleGetArchivedToolPayloads],
  ['create_deployment_environment', handleCreateDeploymentEnvironment],
  ['list_deployment_environments', handleListDeploymentEnvironments],
  ['preview_deployment_routes', handlePreviewDeploymentRoutes],
  ['list_deployment_environment_config', handleListDeploymentEnvironmentConfig],
  ['set_deployment_environment_config', handleSetDeploymentEnvironmentConfig],
  ['report_environment_issue', handleReportEnvironmentIssue],
  ...(['list', 'status', 'propose', 'run', 'cancel'] as const).map(
    (method): [string, McpToolHandler] => [
      `approved_commands_${method}`,
      (id, args, token, env) => handleApprovedCommand(id, args, token, env, method),
    ]
  ),
  ['list_ai_models', handleListAiModels],
  ['run_ai_model', handleRunAiModel],
  ['update_task_status', handleUpdateTaskStatus],
  ['request_human_input', handleRequestHumanInput],
  ['inbox_ask', handleInboxAsk],
  ['inbox_review', handleInboxReview],
  ['inbox_result', handleInboxResult],
  ['inbox_update_item', handleInboxUpdateItem],
  ['inbox_respond', handleInboxRespond],
  ['inbox_resolve', handleInboxResolve],
  ['inbox_cancel_item', handleInboxCancelItem],
  ['inbox_assign', handleInboxAssign],
  ['inbox_comment', handleInboxComment],
  ['inbox_attach', handleInboxAttach],
  ['inbox_list_items', handleInboxListItems],
  ['inbox_get_item', handleInboxGetItem],
  ['request_secret', handleRequestSecret],
  ['list_runtime_env', handleListRuntimeEnv],
  ['wait_for_subtasks', handleWaitForSubtasks],
  ['get_event', handleGetEvent],
  ['ack_event_delivery', handleAckEventDelivery],
  ['send_durable_message', handleSendDurableMessage],
  ['get_pending_messages', handleGetPendingMessages],
  ['ack_message', handleAckMessage],
  ['send_message_to_subtask', handleSendMessageToSubtask],
  ['stop_subtask', handleStopSubtask],
  ['retry_subtask', handleRetrySubtask],
  ['add_dependency', handleAddDependency],
  ['remove_pending_subtask', handleRemovePendingSubtask],
  ['list_tasks', handleListTasks],
  ['get_task_details', handleGetTaskDetails],
  ['search_tasks', handleSearchTasks],
  ['project_insights', handleProjectInsights],
  ['list_sessions', handleListSessions],
  ['get_session_messages', handleGetSessionMessages],
  ['get_resource_history', handleGetResourceHistory],
  ['search_messages', handleSearchMessages],
  ['update_session_topic', handleUpdateSessionTopic],
  ['reply_to_email', handleReplyToEmail],
  ['link_idea', handleLinkIdea],
  ['link_to_idea', handleLinkToIdea],
  ['unlink_from_idea', handleUnlinkFromIdea],
  ['unlink_idea', handleUnlinkIdea],
  ['list_linked_ideas', handleListLinkedIdeas],
  ['find_related_ideas', handleFindRelatedIdeas],
  ['create_idea', handleCreateIdea],
  ['update_idea', handleUpdateIdea],
  ['list_idea_updates', handleListIdeaUpdates],
  ['get_idea', handleGetIdea],
  ['get_linked_context', handleGetLinkedContext],
  ['list_ideas', handleListIdeas],
  ['search_ideas', handleSearchIdeas],
  ['build_and_publish', handleBuildAndPublish],
  ['cancel_publish', handleCancelPublish],
  ['get_publish_status', handleGetPublishStatus],
  ['read_deployment_logs', handleReadDeploymentLogs],
  ['list_deployment_routes', handleListDeploymentRoutes],
  ['get_credential_limits', handleGetCredentialLimits],
  ['list_dispatch_accounts', handleListDispatchAccounts],
  ['expose_port', handleExposePort],
  ['list_project_agents', handleListProjectAgents],
  ['get_peer_agent_output', handleGetPeerAgentOutput],
  ['list_library_files', handleListLibraryFiles],
  ['download_library_file', handleDownloadLibraryFile],
  ['recover_saved_files', handleRecoverSavedFiles],
  ['upload_to_library', handleUploadToLibrary],
  ['replace_library_file', handleReplaceLibraryFile],
  ['display_from_library', handleDisplayFromLibrary],
  ['delete_library_file', handleDeleteLibraryFile],
  ['delete_library_files', handleDeleteLibraryFiles],
  ['update_library_file', handleUpdateLibraryFile],
  ['list_triggers', handleListTriggers],
  ['get_trigger', handleGetTrigger],
  ['create_trigger', handleCreateTrigger],
  ['update_trigger', handleUpdateTrigger],
  ['delete_trigger', handleDeleteTrigger],
  ['list_incident_queue', handleListIncidentQueue],
  ['get_incident', handleGetIncident],
  ['claim_incident', handleClaimIncident],
  ['resolve_incident', handleResolveIncident],
  ['list_agent_profiles', handleListAgentProfiles],
  ['get_agent_profile', handleGetAgentProfile],
  ['create_agent_profile', handleCreateAgentProfile],
  ['update_agent_profile', handleUpdateAgentProfile],
  ['delete_agent_profile', handleDeleteAgentProfile],
  ['add_profile_env_var', handleAddProfileEnvVar],
  ['remove_profile_env_var', handleRemoveProfileEnvVar],
  ['list_profile_env_vars', handleListProfileEnvVars],
  ['list_skills', handleListSkills],
  ['get_skill', handleGetSkill],
  ['create_skill', handleCreateSkill],
  ['update_skill', handleUpdateSkill],
  ['delete_skill', handleDeleteSkill],
  ['add_knowledge', handleAddKnowledge],
  ['update_knowledge', handleUpdateKnowledge],
  ['remove_knowledge', handleRemoveKnowledge],
  ['get_knowledge', handleGetKnowledge],
  ['search_knowledge', handleSearchKnowledge],
  ['get_project_knowledge', handleGetProjectKnowledge],
  ['get_relevant_knowledge', handleGetRelevantKnowledge],
  ['relate_knowledge', handleRelateKnowledge],
  ['get_related', handleGetRelated],
  ['confirm_knowledge', handleConfirmKnowledge],
  ['flag_contradiction', handleFlagContradiction],
  ['start_workflow_run', handleStartWorkflowRun],
  ['get_workflow_run', handleGetWorkflowRun],
  ['create_mission', handleCreateMission],
  ['get_mission', handleGetMission],
  ['publish_mission_state', handlePublishMissionState],
  ['get_mission_state', handleGetMissionState],
  ['publish_handoff', handlePublishHandoff],
  ['get_handoff', handleGetHandoff],
  ['get_orchestrator_status', handleGetOrchestratorStatus],
  ['get_scheduling_queue', handleGetSchedulingQueue],
  ['pause_mission', handlePauseMissionOrch],
  ['resume_mission', handleResumeMissionOrch],
  ['cancel_mission', handleCancelMissionOrch],
  ['override_task_state', handleOverrideTaskState],
  ['add_policy', handleAddPolicy],
  ['list_policies', handleListPolicies],
  ['get_policy', handleGetPolicy],
  ['update_policy', handleUpdatePolicy],
  ['remove_policy', handleRemovePolicy],
]);
