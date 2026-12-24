/**
 * Workspace tools — Category B: Proxied to VM agent (need local container access).
 *
 * These tools replace the standalone workspace-mcp stdio server's container-local tools.
 * Calls are proxied to the VM agent via:
 * Agent -> sam-mcp (Worker) -> VM agent -> docker exec -> result
 *
 * Category A (direct D1/API) and Category C (Worker-side DNS) handlers are in
 * workspace-tools-direct.ts.
 */
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { parsePositiveInt } from '../../lib/route-helpers';
import {
  signNodeManagementToken,
  signPortAccessToken,
  signWorkspaceConnectionToken,
} from '../../services/jwt';
import { fetchNodeAgent } from '../../services/node-agent';
import { getNodeBackendBaseUrl } from '../../services/node-agent-readiness';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';
import { VmAgentResponseError } from './vm-agent-response-error';

// ─── Configurable defaults (Constitution Principle XI) ──────────────────────

/** Timeout for VM agent proxy calls. Override via WORKSPACE_TOOL_TIMEOUT_MS. */
const DEFAULT_WORKSPACE_TOOL_TIMEOUT_MS = 15_000;
function getWorkspaceToolTimeout(env: Env): number {
  return parsePositiveInt(env.WORKSPACE_TOOL_TIMEOUT_MS, DEFAULT_WORKSPACE_TOOL_TIMEOUT_MS);
}

// ─── VM agent tool paths (typed union prevents path traversal) ──────────────

type VmAgentToolPath =
  | 'workspace-info'
  | 'credential-status'
  | 'network-info'
  | 'expose-port'
  | 'diff-summary'
  | 'build-and-publish';

// ─── Shared proxy helper ────────────────────────────────────────────────────

export interface WorkspaceForVmAgent {
  id: string;
  status: string;
  nodeId: string;
  projectId: string;
}

export async function lookupWorkspaceForVmAgent(
  env: Env,
  workspaceId: string,
  projectId: string
): Promise<WorkspaceForVmAgent> {
  const db = drizzle(env.DATABASE, { schema });

  // Look up workspace to get nodeId — scoped to project for defense-in-depth
  const [workspace] = await db
    .select({
      id: schema.workspaces.id,
      status: schema.workspaces.status,
      nodeId: schema.workspaces.nodeId,
      projectId: schema.workspaces.projectId,
    })
    .from(schema.workspaces)
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.projectId, projectId)))
    .limit(1);

  if (!workspace) {
    throw new Error('Workspace not found');
  }
  if (workspace.status !== 'running' && workspace.status !== 'recovery') {
    throw new Error(`Workspace is not accessible (status: ${workspace.status})`);
  }
  if (!workspace.nodeId) {
    throw new Error('Workspace has no assigned node');
  }

  return {
    id: workspace.id,
    status: workspace.status,
    nodeId: workspace.nodeId,
    projectId: workspace.projectId ?? projectId,
  };
}

export function vmAgentUrlForPath(env: Env, nodeId: string, path: string): string {
  return `${getNodeBackendBaseUrl(nodeId, env)}${path}`;
}

function vmAgentToolUrl(
  env: Env,
  nodeId: string,
  workspaceId: string,
  toolPath: VmAgentToolPath
): string {
  return `${getNodeBackendBaseUrl(nodeId, env)}/workspaces/${encodeURIComponent(workspaceId)}/mcp/${toolPath}`;
}

async function fetchVmAgentJson(
  env: Env,
  nodeId: string,
  vmUrl: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  controls?: { noWakeContainer: boolean; recoverContainerOnTimeout: boolean }
): Promise<unknown> {
  if (body) {
    headers['Content-Type'] = 'application/json';
  }

  const fetchOpts: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body) {
    fetchOpts.body = JSON.stringify(body);
  }

  const res = controls
    ? await fetchNodeAgent(nodeId, env, vmUrl, fetchOpts, timeoutMs, controls)
    : await fetchNodeAgent(nodeId, env, vmUrl, fetchOpts, timeoutMs);

  if (!res.ok) {
    const errText = await res.text().catch(() => 'unknown error');
    throw new VmAgentResponseError(res.status, errText);
  }

  return res.json();
}

/**
 * Look up the workspace's node, generate a JWT, and proxy a request to the VM agent.
 * Returns the parsed JSON response from the VM agent.
 */
export async function proxyToVmAgent(
  env: Env,
  workspaceId: string,
  userId: string,
  projectId: string,
  toolPath: VmAgentToolPath,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  timeoutOverrideMs?: number
): Promise<unknown> {
  const workspace = await lookupWorkspaceForVmAgent(env, workspaceId, projectId);

  // Generate workspace token for VM agent auth
  const { token } = await signWorkspaceConnectionToken(userId, workspaceId, env);

  // Construct VM agent URL (two-level subdomain to bypass CF same-zone routing)
  // Token sent as Bearer header (not query param) per workspace_routing.go contract
  const vmUrl = vmAgentToolUrl(env, workspace.nodeId, workspaceId, toolPath);

  const timeoutMs = timeoutOverrideMs ?? getWorkspaceToolTimeout(env);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  return fetchVmAgentJson(env, workspace.nodeId, vmUrl, method, headers, body, timeoutMs);
}

/**
 * Privileged VM-agent proxy for SAM-owned MCP operations. This uses the
 * node-management audience, not browser/workspace-session auth, so direct
 * workspace requests cannot trigger privileged host build/publish behavior.
 */
export async function proxyToVmAgentWithNodeManagement(
  env: Env,
  workspaceId: string,
  userId: string,
  projectId: string,
  toolPath: VmAgentToolPath,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  timeoutOverrideMs?: number
): Promise<unknown> {
  const workspace = await lookupWorkspaceForVmAgent(env, workspaceId, projectId);
  const { token } = await signNodeManagementToken(userId, workspace.nodeId, workspaceId, env);
  const vmUrl = vmAgentToolUrl(env, workspace.nodeId, workspaceId, toolPath);
  const timeoutMs = timeoutOverrideMs ?? getWorkspaceToolTimeout(env);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-SAM-Node-Id': workspace.nodeId,
    'X-SAM-Workspace-Id': workspaceId,
  };

  return fetchVmAgentJson(env, workspace.nodeId, vmUrl, method, headers, body, timeoutMs);
}

export async function startBuildPublishJobOnVm(
  env: Env,
  workspaceId: string,
  userId: string,
  projectId: string,
  nodeId: string,
  publishJobId: string,
  body: unknown,
  timeoutOverrideMs?: number
): Promise<unknown> {
  void projectId;
  const { token } = await signNodeManagementToken(userId, nodeId, workspaceId, env);
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/mcp/build-and-publish-jobs/${encodeURIComponent(publishJobId)}/start`;
  const vmUrl = vmAgentUrlForPath(env, nodeId, path);
  const timeoutMs = timeoutOverrideMs ?? getWorkspaceToolTimeout(env);
  return fetchVmAgentJson(
    env,
    nodeId,
    vmUrl,
    'POST',
    {
      Authorization: `Bearer ${token}`,
      'X-SAM-Node-Id': nodeId,
      'X-SAM-Workspace-Id': workspaceId,
    },
    body,
    timeoutMs
  );
}

/** Durable cancellation is already committed before this best-effort request. */
export async function cancelBuildPublishJobOnVm(
  env: Env,
  workspaceId: string,
  userId: string,
  nodeId: string,
  publishJobId: string,
  timeoutMs: number
): Promise<unknown> {
  const { token } = await signNodeManagementToken(userId, nodeId, workspaceId, env);
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/mcp/build-and-publish-jobs/${encodeURIComponent(publishJobId)}/cancel`;
  return fetchVmAgentJson(
    env,
    nodeId,
    vmAgentUrlForPath(env, nodeId, path),
    'POST',
    {
      Authorization: `Bearer ${token}`,
      'X-SAM-Node-Id': nodeId,
      'X-SAM-Workspace-Id': workspaceId,
    },
    {},
    timeoutMs,
    { noWakeContainer: true, recoverContainerOnTimeout: false }
  );
}

/**
 * Validate that the MCP token has a workspaceId. Returns an error response if not.
 */
export function requireWorkspace(
  requestId: string | number | null,
  tokenData: McpTokenData
): JsonRpcResponse | null {
  if (!tokenData.workspaceId) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'No active workspace for this session. Workspace tools are only available when a workspace is running.'
    );
  }
  return null;
}

// ─── Category B: Proxied to VM agent ────────────────────────────────────────

export async function handleGetWorkspaceInfo(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const err = requireWorkspace(requestId, tokenData);
  if (err) return err;
  try {
    const result = await proxyToVmAgent(
      env,
      tokenData.workspaceId,
      tokenData.userId,
      tokenData.projectId,
      'workspace-info'
    );
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get workspace info: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleGetCredentialStatus(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const err = requireWorkspace(requestId, tokenData);
  if (err) return err;
  try {
    const result = await proxyToVmAgent(
      env,
      tokenData.workspaceId,
      tokenData.userId,
      tokenData.projectId,
      'credential-status'
    );
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get credential status: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleGetNetworkInfo(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const err = requireWorkspace(requestId, tokenData);
  if (err) return err;
  try {
    const result = await proxyToVmAgent(
      env,
      tokenData.workspaceId,
      tokenData.userId,
      tokenData.projectId,
      'network-info'
    );
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get network info: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleExposePort(
  requestId: string | number | null,
  params: Record<string, unknown>,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const err = requireWorkspace(requestId, tokenData);
  if (err) return err;

  const port = params.port;
  if (typeof port !== 'number' || port < 1 || port > 65535) {
    return jsonRpcError(
      requestId,
      INVALID_PARAMS,
      'port is required and must be between 1 and 65535'
    );
  }
  const label = typeof params.label === 'string' ? params.label : undefined;

  try {
    const result = (await proxyToVmAgent(
      env,
      tokenData.workspaceId,
      tokenData.userId,
      tokenData.projectId,
      'expose-port',
      'POST',
      { port, label }
    )) as { port?: number; externalUrl?: string; listening?: boolean };

    // Append port-access token to the external URL for browser auth
    if (result.externalUrl && typeof result.externalUrl === 'string') {
      const portToken = await signPortAccessToken(
        tokenData.userId,
        tokenData.workspaceId,
        port,
        env
      );
      const url = new URL(result.externalUrl);
      url.searchParams.set('port_token', portToken);
      result.externalUrl = url.toString();
    }

    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to expose port: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export async function handleGetWorkspaceDiffSummary(
  requestId: string | number | null,
  tokenData: McpTokenData,
  env: Env
): Promise<JsonRpcResponse> {
  const err = requireWorkspace(requestId, tokenData);
  if (err) return err;
  try {
    const result = await proxyToVmAgent(
      env,
      tokenData.workspaceId,
      tokenData.userId,
      tokenData.projectId,
      'diff-summary'
    );
    return jsonRpcSuccess(requestId, {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return jsonRpcError(
      requestId,
      INTERNAL_ERROR,
      `Failed to get diff summary: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/** Private same-session execution transport; never expose raw upstream errors. */
export async function proxySecretExecOnVm(
  env: Env,
  caller: McpTokenData,
  operation: 'start' | 'status' | 'cancel',
  jobId: string,
  body?: unknown,
  waitMs = 0
): Promise<unknown> {
  // The answer must still arrive inside the request timeout, with time to start the job.
  const bounded = Math.min(waitMs, Math.floor(getWorkspaceToolTimeout(env) / 2));
  return proxyWorkspaceJobOnVm(env, caller, 'secret-exec', operation, jobId, body, bounded);
}
/** Management-authenticated approved jobs never wake or recreate the workspace. */
export async function proxyApprovedCommandOnVm(
  env: Env,
  caller: Pick<McpTokenData, 'workspaceId' | 'projectId' | 'userId' | 'agentSessionId'>,
  operation: 'start' | 'status' | 'cancel',
  runId: string,
  body?: unknown
): Promise<unknown> {
  return proxyWorkspaceJobOnVm(env, caller, 'approved-commands', operation, runId, body);
}

async function proxyWorkspaceJobOnVm(
  env: Env,
  caller: Pick<McpTokenData, 'workspaceId' | 'projectId' | 'userId' | 'agentSessionId'>,
  family: 'secret-exec' | 'approved-commands',
  operation: 'start' | 'status' | 'cancel',
  jobId: string,
  body?: unknown,
  waitMs = 0
): Promise<unknown> {
  const workspace = await lookupWorkspaceForVmAgent(env, caller.workspaceId, caller.projectId);
  const { token } = await signNodeManagementToken(
    caller.userId,
    workspace.nodeId,
    workspace.id,
    env
  );
  const base = `/workspaces/${encodeURIComponent(workspace.id)}/mcp/${family}`;
  const query = new URLSearchParams();
  if (operation !== 'start') query.set('agentSessionId', caller.agentSessionId ?? '');
  // In the query string because VM agents without the option reject unknown body fields.
  if (waitMs > 0) query.set('waitMs', String(waitMs));
  const job =
    operation === 'start'
      ? ''
      : `/${encodeURIComponent(jobId)}${operation === 'cancel' ? '/cancel' : ''}`;
  const path = `${base}${job}${query.size > 0 ? `?${query}` : ''}`;
  return fetchVmAgentJson(
    env,
    workspace.nodeId,
    vmAgentUrlForPath(env, workspace.nodeId, path),
    operation === 'status' ? 'GET' : 'POST',
    {
      Authorization: `Bearer ${token}`,
      'X-SAM-Node-Id': workspace.nodeId,
      'X-SAM-Workspace-Id': workspace.id,
    },
    body,
    getWorkspaceToolTimeout(env),
    { noWakeContainer: true, recoverContainerOnTimeout: false }
  );
}
