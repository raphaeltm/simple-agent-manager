import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useConnectionRecovery } from '../../../src/components/project-message-view/useConnectionRecovery';
import type { ChatSessionResponse } from '../../../src/lib/api';

const api = vi.hoisted(() => ({
  resumeChatSessionAgent: vi.fn(),
  sendFollowUpPrompt: vi.fn(),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  resumeChatSessionAgent: api.resumeChatSessionAgent,
  sendFollowUpPrompt: api.sendFollowUpPrompt,
}));

/**
 * A message sent to an idle chat resumes the agent and then sends. The server's answer names the
 * transcript row it stored, which replaces the sender's optimistic row exactly; matching by text
 * cannot tell a repeated message from its own confirmation. The resume path must hand it on.
 */
function renderIdleRecovery() {
  return renderHook(() =>
    useConnectionRecovery({
      sessionId: 'session-1',
      projectId: 'project-1',
      sessionState: 'idle',
      connectionState: 'connected',
      session: {
        id: 'session-1',
        workspaceId: 'workspace-1',
        agentSessionId: 'agent-session-1',
        status: 'active',
      } as ChatSessionResponse,
      isProvisioning: false,
      canDriveSession: false,
      setSession: vi.fn(),
    })
  );
}

describe('useConnectionRecovery: a follow-up sent through a resume', () => {
  beforeEach(() => {
    api.resumeChatSessionAgent.mockReset().mockResolvedValue({});
    api.sendFollowUpPrompt.mockReset();
  });

  it('passes the server reply, with the stored message id, to onDelivered', async () => {
    const reply = { status: 'queued', messageId: 'stored-1' };
    api.sendFollowUpPrompt.mockResolvedValue(reply);
    const onDelivered = vi.fn();
    const onFailed = vi.fn();
    const { result } = renderIdleRecovery();

    await act(async () => {
      result.current.resumeAndSend('continue', { onDelivered, onFailed });
    });

    expect(api.sendFollowUpPrompt).toHaveBeenCalledWith('project-1', 'session-1', 'continue');
    expect(onDelivered).toHaveBeenCalledWith(reply);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('control: a failed send reports failure, not delivery', async () => {
    api.sendFollowUpPrompt.mockRejectedValue(new Error('offline'));
    const onDelivered = vi.fn();
    const onFailed = vi.fn();
    const { result } = renderIdleRecovery();

    await act(async () => {
      result.current.resumeAndSend('continue', { onDelivered, onFailed });
    });

    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onDelivered).not.toHaveBeenCalled();
  });
});
