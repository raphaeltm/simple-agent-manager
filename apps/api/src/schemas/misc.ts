import {
  MAX_HUMAN_INPUT_OPTION_LENGTH,
  PROMPT_DELIVERY_INTENTS,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import { MAX_RESOURCE_ID_LENGTH } from './_validator';
import { TaskAgentOverrideFields, TaskAttachmentSchema } from './tasks';

// Workspace connections (chat, boot logs, files and Git)
export const WorkspaceConnectionRequestSchema = v.object({
  workspaceId: v.string(),
});

// API tokens
export const ApiTokenCreateSchema = v.object({
  name: v.optional(v.string()),
});

export const ApiTokenRedeemSchema = v.object({
  token: v.optional(v.string()),
});

export const DeviceApproveSchema = v.object({
  userCode: v.optional(v.string()),
});

export const DeviceTokenSchema = v.object({
  deviceCode: v.optional(v.string()),
});

// Cached commands — name is optional because the handler filters entries
// without a name (graceful degradation for agent-submitted data)
const CachedCommandSchema = v.object({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
});

export const SaveCachedCommandsSchema = v.object({
  agentType: v.string(),
  commands: v.array(CachedCommandSchema),
});

// TTS
export const TtsRequestSchema = v.object({
  text: v.optional(v.string()),
  storageId: v.optional(v.string()),
  mode: v.optional(v.picklist(['full', 'summary'])),
});

// Chat
export const CreateChatSessionSchema = v.object({
  workspaceId: v.optional(v.string()),
  topic: v.optional(v.string()),
});

export const SendChatMessageSchema = v.object({
  content: v.optional(v.string()),
  attachments: v.optional(v.array(TaskAttachmentSchema)),
  /** `steer` adds the message to the running turn when possible; default `queue`. */
  deliveryIntent: v.optional(v.picklist(PROMPT_DELIVERY_INTENTS)),
});

export const ResolveAttentionAnswerSchema = v.object({
  answer: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_HUMAN_INPUT_OPTION_LENGTH)),
});

export const StartChatSessionSchema = v.object({
  message: v.optional(v.string()),
  agentProfileId: v.optional(v.string()),
  skillId: v.optional(v.string()),
  parentTaskId: v.optional(v.string()),
  contextSummary: v.optional(v.string()),
  ...TaskAgentOverrideFields,
  /** An open idea in this project this conversation starts from; linked before the agent starts. */
  sourceIdeaId: v.optional(v.pipe(v.string(), v.maxLength(MAX_RESOURCE_ID_LENGTH))),
});

export const LinkTaskToChatSchema = v.object({
  taskId: v.optional(v.string()),
  context: v.optional(v.string()),
});

// GCP
export const GcpOAuthHandleSchema = v.object({
  oauthHandle: v.string(),
});

export const GcpSetupSchema = v.object({
  oauthHandle: v.string(),
  gcpProjectId: v.string(),
  defaultZone: v.string(),
});

// Project deployment
export const ProjectDeploymentSetupSchema = v.object({
  oauthHandle: v.string(),
  gcpProjectId: v.string(),
});

// Client errors — entries are v.unknown() because the route handler does
// per-entry validation (skipping malformed entries, processing extra fields
// like level, context that vary per entry)
export const ClientErrorBatchSchema = v.object({
  errors: v.array(v.unknown()),
});

// Node heartbeat
const NodeMetricsSchema = v.object({
  cpuLoadAvg1: v.optional(v.number()),
  memoryPercent: v.optional(v.number()),
  diskPercent: v.optional(v.number()),
  keptChats: v.optional(v.number()),
  keptBytes: v.optional(v.number()),
  workspaceMemory: v.optional(
    v.array(
      v.object({
        workspaceId: v.string(),
        memoryUsageBytes: v.number(),
        memoryLimitBytes: v.optional(v.number()),
        memoryPercent: v.optional(v.number()),
        containerId: v.optional(v.string()),
        containerName: v.optional(v.string()),
        collectedAt: v.optional(v.string()),
      })
    )
  ),
});

const DeploymentStateSchema = v.object({
  environmentId: v.optional(v.string()),
  appliedSeq: v.optional(v.number()),
  status: v.optional(v.string()),
  errorMessage: v.optional(v.string()),
  routingRevision: v.optional(v.number()),
  routingStatus: v.optional(v.string()),
  routingError: v.optional(v.string()),
  services: v.optional(v.unknown()),
  deployStatus: v.optional(v.unknown()),
  diskTelemetry: v.optional(v.unknown()),
  environments: v.optional(
    v.array(
      v.object({
        environmentId: v.string(),
        appliedSeq: v.optional(v.number()),
        status: v.optional(v.string()),
        errorMessage: v.optional(v.string()),
        routingRevision: v.optional(v.number()),
        routingStatus: v.optional(v.string()),
        routingError: v.optional(v.string()),
        services: v.optional(v.unknown()),
        deployStatus: v.optional(v.unknown()),
        diskTelemetry: v.optional(v.unknown()),
      })
    )
  ),
});

export const NodeHeartbeatSchema = v.object({
  activeWorkspaces: v.optional(v.number()),
  creatingWorkspaces: v.optional(v.number()),
  nodeId: v.optional(v.string()),
  agentVersion: v.optional(v.string()),
  /** Docker daemon the agent set up ('root' | 'rootless'); absent from older agents. */
  dockerMode: v.optional(v.string()),
  /** Why the agent could not run the recorded Docker mode safely. */
  dockerModeProblem: v.optional(v.string()),
  /** Docker server version the agent's daemon reports running (e.g. the pinned rootless version). */
  dockerVersion: v.optional(v.string()),
  metrics: v.optional(NodeMetricsSchema),
  deployment: v.optional(DeploymentStateSchema),
});

// Node error report — entries are v.unknown() for the same reason as client errors
export const NodeErrorBatchSchema = v.object({
  errors: v.array(v.unknown()),
});

// Admin analytics forward
export const AdminLogQuerySchema = v.object({
  timeRange: v.object({
    start: v.string(),
    end: v.string(),
  }),
  levels: v.optional(v.array(v.string())),
  search: v.optional(v.string()),
  limit: v.optional(v.number()),
  cursor: v.optional(v.string()),
  queryId: v.optional(v.string()),
  scriptName: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^[a-zA-Z0-9_-]{1,64}$/, 'scriptName must contain 1-64 safe characters')
    )
  ),
});

export const RunDebugDiagnosisSchema = v.object({
  errorId: v.optional(v.string()),
  startTime: v.optional(v.string()),
  endTime: v.optional(v.string()),
});

export const SaveDebugDiagnosisIdeaSchema = v.object({
  projectId: v.string(),
  title: v.optional(v.string()),
});

// UI Governance schemas (replacing manual validators)
export const UIStandardUpsertSchema = v.object({
  status: v.picklist(['draft', 'review', 'active', 'deprecated']),
  name: v.string(),
  visualDirection: v.string(),
  mobileFirstRulesRef: v.string(),
  accessibilityRulesRef: v.string(),
  ownerRole: v.string(),
});

const ComponentCategorySchema = v.picklist([
  'input',
  'navigation',
  'feedback',
  'layout',
  'display',
  'overlay',
]);
const ComponentStatusSchema = v.picklist(['draft', 'ready', 'deprecated']);

export const ComponentDefinitionCreateSchema = v.object({
  standardId: v.string(),
  name: v.string(),
  category: ComponentCategorySchema,
  supportedSurfaces: v.array(v.string()),
  requiredStates: v.array(v.string()),
  usageGuidance: v.string(),
  accessibilityNotes: v.string(),
  mobileBehavior: v.string(),
  desktopBehavior: v.string(),
  status: ComponentStatusSchema,
});

export const ComponentDefinitionUpdateSchema = v.object({
  supportedSurfaces: v.optional(v.array(v.string())),
  requiredStates: v.optional(v.array(v.string())),
  usageGuidance: v.optional(v.string()),
  accessibilityNotes: v.optional(v.string()),
  mobileBehavior: v.optional(v.string()),
  desktopBehavior: v.optional(v.string()),
  status: v.optional(ComponentStatusSchema),
});

export const ComplianceRunCreateSchema = v.object({
  standardId: v.string(),
  checklistVersion: v.string(),
  authorType: v.picklist(['human', 'agent']),
  changeRef: v.string(),
});

export const ExceptionRequestCreateSchema = v.object({
  standardId: v.string(),
  requestedBy: v.string(),
  rationale: v.string(),
  scope: v.string(),
  expirationDate: v.string(),
});

const MigrationWorkItemStatusSchema = v.picklist([
  'backlog',
  'planned',
  'in-progress',
  'completed',
  'verified',
]);

export const MigrationWorkItemCreateSchema = v.object({
  standardId: v.string(),
  surface: v.picklist(['control-plane', 'agent-ui']),
  targetRef: v.string(),
  priority: v.picklist(['high', 'medium', 'low']),
  status: MigrationWorkItemStatusSchema,
  owner: v.string(),
  dueMilestone: v.optional(v.string()),
  notes: v.optional(v.string()),
});

export const MigrationWorkItemPatchSchema = v.object({
  status: MigrationWorkItemStatusSchema,
  owner: v.optional(v.string()),
  notes: v.optional(v.string()),
});
