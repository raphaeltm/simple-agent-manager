import type {
  AgentSession,
  CreateAgentSessionRequest,
  DetectedPort,
  Event,
  PortsResponse,
  UpdateWorkspaceRequest,
  WorkspaceConnectionTokenResponse,
  WorkspacePortsState,
  WorkspaceResponse,
} from '@simple-agent-manager/shared';

import { readResponseJsonRecord, requireArray } from '../runtime-validation';
import { API_URL, request } from './client';

export async function listWorkspaces(
  status?: string,
  nodeId?: string,
  projectId?: string
): Promise<WorkspaceResponse[]> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (nodeId) params.set('nodeId', nodeId);
  if (projectId) params.set('projectId', projectId);
  const url = params.toString() ? `/api/workspaces?${params.toString()}` : '/api/workspaces';
  return request<WorkspaceResponse[]>(url);
}

export async function getWorkspace(id: string): Promise<WorkspaceResponse> {
  return request<WorkspaceResponse>(`/api/workspaces/${id}`);
}

export async function updateWorkspace(
  id: string,
  data: UpdateWorkspaceRequest
): Promise<WorkspaceResponse> {
  return request<WorkspaceResponse>(`/api/workspaces/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
}

export async function updateWorkspacePortsPublic(
  id: string,
  enabled: boolean
): Promise<WorkspaceResponse> {
  return request<WorkspaceResponse>(`/api/workspaces/${id}/ports-public`, {
    method: 'PATCH',
    body: JSON.stringify({ enabled }),
  });
}

/** A chat saved as sleeping: its workspace is being ended, the next message wakes it. */
export interface SleepingWorkspaceResult {
  status: 'sleeping';
  workspaceId: string;
  chatSessionId: string;
  snapshotExpiresAt: string;
}

/**
 * What `POST /api/workspaces/:id/stop` answers. On a person's own machine Stop saves the chat
 * as sleeping and starts ending the workspace (`apps/api/src/routes/workspaces/workspace-stop.ts`),
 * so the workspace row may already be gone, or go soon after, when the answer arrives.
 */
export type StopWorkspaceResult = { status: 'stopping' | 'stopped' } | SleepingWorkspaceResult;

export async function stopWorkspace(id: string): Promise<StopWorkspaceResult> {
  return request<StopWorkspaceResult>(`/api/workspaces/${id}/stop`, {
    method: 'POST',
  });
}

/**
 * True when Stop kept the chat as a sleeping chat instead of stopping the workspace. Callers must
 * stop reading the workspace (it is being deleted) and point the person at the chat instead.
 */
export function isStopKeptChatSleeping(
  result: StopWorkspaceResult
): result is SleepingWorkspaceResult {
  return (
    result.status === 'sleeping' &&
    typeof result.chatSessionId === 'string' &&
    result.chatSessionId.length > 0
  );
}

export async function sleepWorkspace(id: string): Promise<SleepingWorkspaceResult> {
  return request<SleepingWorkspaceResult>(`/api/workspaces/${id}/sleep`, {
    method: 'POST',
  });
}

export async function restartWorkspace(id: string): Promise<{ status: string }> {
  return request<{ status: string }>(`/api/workspaces/${id}/restart`, {
    method: 'POST',
  });
}

export async function rebuildWorkspace(id: string): Promise<{ status: string }> {
  return request<{ status: string }>(`/api/workspaces/${id}/rebuild`, {
    method: 'POST',
  });
}

export async function deleteWorkspace(id: string): Promise<void> {
  return request<void>(`/api/workspaces/${id}`, {
    method: 'DELETE',
  });
}

/**
 * Fetch workspace events directly from the VM Agent.
 * Requires a workspace JWT token for authentication.
 */
export async function listWorkspaceEvents(
  workspaceUrl: string,
  workspaceId: string,
  token: string,
  limit = 100,
  cursor?: string
): Promise<{ events: Event[]; nextCursor?: string | null }> {
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  params.set('token', token);
  if (cursor) params.set('cursor', cursor);

  const res = await fetch(
    `${workspaceUrl}/workspaces/${encodeURIComponent(workspaceId)}/events?${params.toString()}`
  );
  if (!res.ok) {
    const text = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to load workspace events: ${text}`);
  }
  const data = await readResponseJsonRecord(res, 'workspace.events');
  const nextCursor =
    typeof data.nextCursor === 'string' || data.nextCursor === null ? data.nextCursor : null;
  return { events: requireArray(data, 'events', 'workspace.events') as Event[], nextCursor };
}

// =============================================================================
// Port Detection
// =============================================================================

/**
 * Fetch detected ports from the VM Agent.
 * Requires a workspace JWT token for authentication.
 */
export async function listWorkspacePorts(
  workspaceUrl: string,
  workspaceId: string,
  token: string,
  signal?: AbortSignal
): Promise<PortsResponse> {
  const params = new URLSearchParams();
  params.set('token', token);

  const res = await fetch(
    `${workspaceUrl}/workspaces/${encodeURIComponent(workspaceId)}/ports?${params.toString()}`,
    signal ? { signal } : undefined
  );
  if (!res.ok) {
    const text = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to load workspace ports: ${text}`);
  }
  const data = await readResponseJsonRecord(res, 'workspace.ports');
  const ports = requireArray(data, 'ports', 'workspace.ports') as DetectedPort[];
  const state = parseWorkspacePortsState(data.state);
  return {
    ports,
    state,
    workspaceStatus:
      typeof data.workspaceStatus === 'string'
        ? (data.workspaceStatus as PortsResponse['workspaceStatus'])
        : null,
    retryable: typeof data.retryable === 'boolean' ? data.retryable : state === 'not_ready',
    message: typeof data.message === 'string' ? data.message : undefined,
    diagnostics:
      data.diagnostics && typeof data.diagnostics === 'object' && !Array.isArray(data.diagnostics)
        ? (data.diagnostics as Record<string, unknown>)
        : undefined,
  };
}

function parseWorkspacePortsState(value: unknown): WorkspacePortsState {
  switch (value) {
    case 'ready':
    case 'not_ready':
    case 'sleeping':
    case 'stopped':
    case 'evicted':
    case 'deleted':
    case 'gone':
    case 'error':
      return value;
    default:
      return 'ready';
  }
}

/** Build the authenticated port-access redirect URL (API mints token and 302-redirects). */
export function getPortAccessUrl(workspaceId: string, port: number): string {
  return `${API_URL}/api/workspaces/${encodeURIComponent(workspaceId)}/port-access?port=${port}`;
}

// =============================================================================
// Agent Sessions
// =============================================================================
export async function listAgentSessions(workspaceId: string): Promise<AgentSession[]> {
  return request<AgentSession[]>(`/api/workspaces/${workspaceId}/agent-sessions`);
}

/**
 * Fetch agent sessions directly from the VM Agent with live SessionHost state.
 * Returns enriched sessions with hostStatus and viewerCount fields.
 * Requires a workspace JWT token for authentication (same as other VM Agent direct calls).
 */
export async function listAgentSessionsLive(
  workspaceUrl: string,
  workspaceId: string,
  token: string
): Promise<AgentSession[]> {
  const params = new URLSearchParams({ token });
  const url = `${workspaceUrl}/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions?${params.toString()}`;
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    const text = await res.text().catch(() => 'Unknown error');
    throw new Error(`Failed to load live agent sessions: ${text}`);
  }
  const data = await readResponseJsonRecord(res, 'workspace.agent_sessions_live');
  return requireArray(data, 'sessions', 'workspace.agent_sessions_live') as AgentSession[];
}

export async function createAgentSession(
  workspaceId: string,
  data: CreateAgentSessionRequest = {}
): Promise<AgentSession> {
  return request<AgentSession>(`/api/workspaces/${workspaceId}/agent-sessions`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function renameAgentSession(
  workspaceId: string,
  sessionId: string,
  label: string
): Promise<AgentSession> {
  return request<AgentSession>(`/api/workspaces/${workspaceId}/agent-sessions/${sessionId}`, {
    method: 'PATCH',
    body: JSON.stringify({ label }),
  });
}

export async function stopAgentSession(
  workspaceId: string,
  sessionId: string
): Promise<{ status: string }> {
  return request<{ status: string }>(
    `/api/workspaces/${workspaceId}/agent-sessions/${sessionId}/stop`,
    {
      method: 'POST',
    }
  );
}

export async function resumeAgentSession(
  workspaceId: string,
  sessionId: string
): Promise<AgentSession> {
  return request<AgentSession>(
    `/api/workspaces/${workspaceId}/agent-sessions/${sessionId}/resume`,
    {
      method: 'POST',
    }
  );
}

// =============================================================================
// Workspace connections
// =============================================================================
export async function getWorkspaceConnectionToken(
  workspaceId: string
): Promise<WorkspaceConnectionTokenResponse> {
  return request<WorkspaceConnectionTokenResponse>('/api/workspace-connection/token', {
    method: 'POST',
    body: JSON.stringify({ workspaceId }),
  });
}
