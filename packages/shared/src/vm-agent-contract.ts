/**
 * VM Agent Contract Types
 *
 * Formal type definitions and Zod schemas for ALL request/response payloads
 * between the control plane (TypeScript API on Cloudflare Workers) and the
 * VM agent (Go on Hetzner VMs).
 *
 * These schemas serve as the single source of truth for the HTTP boundary
 * and can validate payloads at runtime on both sides.
 */

import { z } from 'zod';

// =============================================================================
// Shared Enums & Primitives
// =============================================================================

export const WorkspaceStatusSchema = z.enum([
  'creating',
  'running',
  'recovery',
  'stopped',
  'evicted',
  'error',
]);

export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool']);

// =============================================================================
// Standardized Error Response
// =============================================================================

export const ErrorResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
});

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

// =============================================================================
// Control Plane -> VM Agent: GET /health
// =============================================================================
// This endpoint is unauthenticated (used for monitoring/liveness checks),
// so it MUST NOT expose workspace IDs or other sensitive data.

export const HealthResponseSchema = z.object({
  status: z.literal('healthy'),
  // nodeId, activeWorkspaces, and sessions removed — the health endpoint
  // is unauthenticated, so it must not leak infrastructure identifiers
  // or operational metrics.
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

// =============================================================================
// Control Plane -> VM Agent: POST /workspaces
// =============================================================================

export const CreateWorkspaceAgentRequestSchema = z.object({
  workspaceId: z.string().min(1),
  repository: z.string(),
  branch: z.string(),
  repoProvider: z.enum(['github', 'artifacts', 'gitlab']).optional(),
  cloneUrl: z.string().optional(),
  repositoryHost: z.string().optional(),
  repositoryPath: z.string().optional(),
  callbackToken: z.string().optional(),
  projectId: z.string().optional(),
  taskId: z.string().optional(),
  gitUserName: z.string().nullish(),
  gitUserEmail: z.string().nullish(),
  githubId: z.string().nullish(),
  lightweight: z.boolean().optional(),
});

export type CreateWorkspaceAgentRequest = z.infer<typeof CreateWorkspaceAgentRequestSchema>;

export const CreateWorkspaceAgentResponseSchema = z.object({
  workspaceId: z.string(),
  status: z.literal('creating'),
});

export type CreateWorkspaceAgentResponse = z.infer<typeof CreateWorkspaceAgentResponseSchema>;

// =============================================================================
// Control Plane -> VM Agent: DELETE /workspaces/:id
// =============================================================================

export const WorkspacePhysicalDeletionIdentitySchema = z.object({
  workspaceId: z.string(),
  nodeId: z.string(),
  nodeRuntimeIncarnationId: z.string().min(1),
  userId: z.string(),
  workspaceGeneration: z.string(),
});

export const DeleteWorkspaceAgentRequestSchema = WorkspacePhysicalDeletionIdentitySchema.extend({
  deletionMode: z.enum(['automatic', 'explicit']),
  preservationExpiresAt: z.string().datetime().optional(),
});

export type DeleteWorkspaceAgentRequest = z.infer<typeof DeleteWorkspaceAgentRequestSchema>;

export const DeleteWorkspaceAgentResponseSchema = WorkspacePhysicalDeletionIdentitySchema.extend({
  success: z.literal(true),
  physicalDeleted: z.literal(true),
});

export type DeleteWorkspaceAgentResponse = z.infer<typeof DeleteWorkspaceAgentResponseSchema>;

// =============================================================================
// Control Plane -> VM Agent: POST /workspaces/:id/agent-sessions
// =============================================================================

/**
 * One MCP server injected into an ACP session.
 *
 * `name` is additive and optional on purpose (rule 54): a vm-agent built before this field
 * existed ignores unknown JSON keys and falls back to its legacy positional naming, so a new
 * control plane still works against an old agent. `token` stays a required string — an empty
 * value means "no auth", which every harness already handles by omitting the auth header.
 */
export const McpServerEntrySchema = z.object({
  url: z.string().url(),
  token: z.string(),
  /** Agent-visible server name. Tools are namespaced by it. */
  name: z.string().optional(),
  /**
   * Custom HTTP headers sent alongside the bearer token. Additive for the same reason as
   * `name`: the control plane sends it only when non-empty, and an older vm-agent ignores it.
   */
  headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});

export type McpServerEntry = z.infer<typeof McpServerEntrySchema>;

export const CreateAgentSessionAgentRequestSchema = z.object({
  sessionId: z.string().min(1),
  label: z.string().nullable(),
  chatSessionId: z.string().optional(),
  projectId: z.string().optional(),
  mcpServers: z.array(McpServerEntrySchema).optional(),
  acpInteractions: z
    .object({
      protocolVersion: z.number(),
      enabled: z.boolean(),
      formsEnabled: z.boolean(),
      urlsEnabled: z.boolean(),
    })
    .passthrough()
    .optional(),
});

export type CreateAgentSessionAgentRequest = z.infer<typeof CreateAgentSessionAgentRequestSchema>;

export const AgentSessionResponseSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  status: z.string(),
  label: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  stoppedAt: z.string().nullable().optional(),
  suspendedAt: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  acpSessionId: z.string().optional(),
  agentType: z.string().optional(),
});

export type AgentSessionAgentResponse = z.infer<typeof AgentSessionResponseSchema>;

// =============================================================================
// VM Agent -> Control Plane (Callbacks):
// POST /api/workspaces/:id/ready
// =============================================================================

export const WorkspaceReadyRequestSchema = z.object({
  status: z.enum(['running', 'recovery']).optional(),
});

export type WorkspaceReadyRequest = z.infer<typeof WorkspaceReadyRequestSchema>;

export const WorkspaceReadyResponseSchema = z.object({
  success: z.boolean(),
  reason: z.string().optional(),
});

export type WorkspaceReadyResponse = z.infer<typeof WorkspaceReadyResponseSchema>;

// =============================================================================
// VM Agent -> Control Plane (Callbacks):
// POST /api/workspaces/:id/provisioning-failed
// =============================================================================

export const ProvisioningFailedRequestSchema = z.object({
  errorMessage: z.string().optional(),
});

export type ProvisioningFailedRequest = z.infer<typeof ProvisioningFailedRequestSchema>;

export const ProvisioningFailedResponseSchema = z.object({
  success: z.boolean(),
  reason: z.string().optional(),
});

export type ProvisioningFailedResponse = z.infer<typeof ProvisioningFailedResponseSchema>;

// =============================================================================
// VM Agent -> Control Plane (Callbacks):
// POST /api/workspaces/:id/messages
// =============================================================================

export const PersistMessageItemSchema = z.object({
  messageId: z.string().min(1),
  sessionId: z.string().min(1),
  role: MessageRoleSchema,
  content: z.string().min(1),
  toolMetadata: z.string().nullable().optional(),
  timestamp: z.string().min(1),
});

export type PersistMessageItemContract = z.infer<typeof PersistMessageItemSchema>;

export const PersistMessageBatchRequestSchema = z.object({
  messages: z.array(PersistMessageItemSchema).min(1).max(100),
});

export type PersistMessageBatchRequestContract = z.infer<typeof PersistMessageBatchRequestSchema>;

export const PersistMessageBatchResponseSchema = z.object({
  persisted: z.number().int().min(0),
  duplicates: z.number().int().min(0),
});

export type PersistMessageBatchResponseContract = z.infer<typeof PersistMessageBatchResponseSchema>;

// =============================================================================
// JWT Token Claims
// =============================================================================

export const CallbackTokenClaimsSchema = z.object({
  workspace: z.string(),
  type: z.literal('callback'),
  scope: z.enum(['node', 'workspace']),
  iss: z.string(),
  sub: z.string(),
  aud: z.literal('workspace-callback'),
  exp: z.number(),
  iat: z.number(),
});

export type CallbackTokenClaims = z.infer<typeof CallbackTokenClaimsSchema>;

export const NodeManagementTokenClaimsSchema = z.object({
  type: z.literal('node-management'),
  node: z.string(),
  workspace: z.string().optional(),
  iss: z.string(),
  sub: z.string(),
  aud: z.literal('node-management'),
  exp: z.number(),
  iat: z.number(),
});

export type NodeManagementTokenClaims = z.infer<typeof NodeManagementTokenClaimsSchema>;

// =============================================================================
// ACP Session Reconciliation (VM Agent → Control Plane)
// Spec 027: DO-Owned ACP Session Lifecycle
// =============================================================================

export const AcpSessionStatusReportSchema = z.object({
  status: z.enum(['running', 'completed', 'failed']),
  acpSdkSessionId: z.string().optional(),
  errorMessage: z.string().optional(),
  nodeId: z.string().min(1),
});

export type AcpSessionStatusReportContract = z.infer<typeof AcpSessionStatusReportSchema>;

export const AcpSessionHeartbeatSchema = z.object({
  nodeId: z.string().min(1),
  acpSdkSessionId: z.string().optional(),
});

export type AcpSessionHeartbeatContract = z.infer<typeof AcpSessionHeartbeatSchema>;

export const AcpSessionReconciliationItemSchema = z.object({
  id: z.string(),
  chatSessionId: z.string(),
  workspaceId: z.string(),
  status: z.enum(['assigned', 'running']),
  initialPrompt: z.string().nullable(),
  agentType: z.string().nullable(),
});

export const AcpSessionReconciliationResponseSchema = z.object({
  sessions: z.array(AcpSessionReconciliationItemSchema),
});

export type AcpSessionReconciliationResponse = z.infer<
  typeof AcpSessionReconciliationResponseSchema
>;

// =============================================================================
// Contract Constants
// =============================================================================

/** Maximum messages per batch */
export const MAX_BATCH_SIZE = 100;

/** Default callback token expiry in milliseconds (24 hours) */
export const DEFAULT_CALLBACK_TOKEN_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** Default node management token expiry in milliseconds (1 hour) */
export const DEFAULT_NODE_MANAGEMENT_TOKEN_EXPIRY_MS = 60 * 60 * 1000;

/** Default browser/workspace workspace connection token expiry in milliseconds (1 hour) */
export const DEFAULT_WORKSPACE_CONNECTION_TOKEN_EXPIRY_MS = 60 * 60 * 1000;

/** JWT algorithm used for all tokens */
export const JWT_ALGORITHM = 'RS256' as const;

/** Audience values for token types */
export const JWT_AUDIENCES = {
  // Deployed agents validate this wire value; keep it through rollout.
  workspaceConnection: 'workspace-terminal',
  callback: 'workspace-callback',
  nodeManagement: 'node-management',
} as const;
