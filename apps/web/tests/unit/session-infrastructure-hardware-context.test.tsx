import type { NodeResponse, WorkspaceResponse } from '@simple-agent-manager/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useSessionInfrastructure } from '../../src/components/project-message-view/useSessionInfrastructure';
import { ApiClientError } from '../../src/lib/api/client';
const api = vi.hoisted(() => ({ getWorkspace: vi.fn(), getNode: vi.fn() }));
vi.mock('../../src/lib/api', () => api);

describe('session infrastructure identity', () => {
  it('clears the previous host immediately when switching sessions, even before new API reads finish', async () => {
    const firstWorkspace = { id: 'ws-first', nodeId: 'node-first' } as WorkspaceResponse;
    const firstNode = { id: 'node-first', observedProviderInstanceVcpuCount: 12 } as NodeResponse;
    api.getWorkspace.mockImplementation((id: string) =>
      id === 'ws-first' ? Promise.resolve(firstWorkspace) : new Promise(() => {})
    );
    api.getNode.mockResolvedValue(firstNode);
    const { result, rerender } = renderHook(({ id }) => useSessionInfrastructure(id), {
      initialProps: { id: 'ws-first' },
    });
    await waitFor(() => expect(result.current.node?.id).toBe('node-first'));
    rerender({ id: 'ws-second' });
    expect(result.current.workspace).toBeNull();
    expect(result.current.node).toBeNull();
  });

  describe('a workspace that is gone', () => {
    afterEach(() => {
      vi.useRealTimers();
      api.getWorkspace.mockReset();
    });

    // An own-machine Stop keeps the chat sleeping and SAM removes the workspace, so the chat
    // page's read answers 404. Asking again cannot succeed and only adds console 404s.
    it('asks once and does not retry a 404', async () => {
      vi.useFakeTimers();
      api.getWorkspace.mockRejectedValue(
        new ApiClientError('NOT_FOUND', 'Workspace not found', 404)
      );
      const { result } = renderHook(() => useSessionInfrastructure('ws-removed'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.getWorkspace).toHaveBeenCalledTimes(1);
      expect(result.current.workspace).toBeNull();
    });

    it('control: still retries a failure that can pass', async () => {
      vi.useFakeTimers();
      api.getWorkspace.mockRejectedValue(new ApiClientError('INTERNAL_ERROR', 'boom', 500));
      renderHook(() => useSessionInfrastructure('ws-flaky'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(api.getWorkspace.mock.calls.length).toBeGreaterThan(1);
    });
  });
});
