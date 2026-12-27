import type { WorkspaceResponse } from '@simple-agent-manager/shared';
import { useCallback } from 'react';

import { useTokenRefresh } from '../../hooks/useTokenRefresh';
import { useWorkspacePorts } from '../../hooks/useWorkspacePorts';
import { getWorkspaceConnectionToken } from '../../lib/api';
import { isWorkspaceOperational } from '../../lib/workspace-status-utils';

/**
 * Ports the chat's workspace is listening on. Scanning needs a workspace connection token,
 * refreshed while the workspace runs.
 */
export function useSessionWorkspacePorts(
  workspaceId: string | null | undefined,
  workspace: WorkspaceResponse | null
) {
  const isWorkspaceRunning = isWorkspaceOperational(workspace?.status);
  const fetchToken = useCallback(async () => {
    if (!workspaceId) throw new Error('No workspace ID');
    return getWorkspaceConnectionToken(workspaceId);
  }, [workspaceId]);

  const { token: connectionToken } = useTokenRefresh({
    fetchToken,
    enabled: !!workspaceId && isWorkspaceRunning,
  });

  return useWorkspacePorts(
    workspace?.url ?? undefined,
    workspaceId ?? undefined,
    connectionToken ?? undefined,
    workspace?.status
  ).ports;
}
