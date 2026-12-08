/**
 * After Stop on the workspace page, the linked chat's agent session is `stopped`, and prompt
 * delivery refuses a stopped agent session. The workspace chat must restart it before sending
 * a follow-up, as the project chat does, instead of silently dropping the prompt.
 *
 * Driven through the real `WorkspaceChatView` composer: type, press Send.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeWebSocket } from '../helpers/fake-websocket';

// Cloudflare behaviour: every platform service present (absent case: platform-capabilities-ui.test.tsx).
vi.mock('../../../src/hooks/usePlatformCapabilities', () => ({
  usePlatformCapabilities: () => ({ speechToText: true, textToSpeech: true }),
}));

const mocks = vi.hoisted(() => ({
  getChatSession: vi.fn(),
  getChatSessionState: vi.fn(),
  getSessionAccess: vi.fn(),
  listChatMessages: vi.fn(),
  resumeChatSessionAgent: vi.fn(),
  sendFollowUpPrompt: vi.fn(),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getChatSession: mocks.getChatSession,
  getChatSessionState: mocks.getChatSessionState,
  getSessionAccess: mocks.getSessionAccess,
  listChatMessages: mocks.listChatMessages,
  getTranscribeApiUrl: vi.fn(() => 'https://api.test/api/transcribe'),
  getTtsApiUrl: vi.fn(() => 'https://api.test/api/tts'),
  resetIdleTimer: vi.fn(),
  sendFollowUpPrompt: mocks.sendFollowUpPrompt,
  resumeChatSessionAgent: mocks.resumeChatSessionAgent,
  uploadSessionFiles: vi.fn(),
  cancelAgentPrompt: vi.fn(),
}));

vi.mock('../../../src/contexts/GlobalAudioContext', () => ({
  useGlobalAudio: () => ({ startPlayback: vi.fn() }),
}));

vi.mock('react-virtuoso', async () => {
  const { createVirtuosoModuleMock } = await import('../../helpers/virtuoso-mock');
  return createVirtuosoModuleMock();
});

vi.mock('@simple-agent-manager/acp-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simple-agent-manager/acp-client')>();
  return {
    ...actual,
    MessageBubble: ({ text, role }: { text: string; role: string }) => (
      <div data-testid={`acp-message-${role}`}>{text}</div>
    ),
  };
});

const { WorkspaceChatView } = await import('../../../src/pages/workspace/WorkspaceChatView');
const { resetVirtuosoMock } = await import('../../helpers/virtuoso-mock');

const SESSION_ID = 'chat-linked-1';
const AGENT_SESSION_ID = 'agent-linked-1';

vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'test-viewer' }));

function sessionRead() {
  return {
    session: {
      id: SESSION_ID,
      workspaceId: 'ws-1',
      topic: 'Linked chat',
      status: 'active',
      messageCount: 1,
      createdAt: 1_000,
      endedAt: null,
      viewerAccess: 'owner',
      agentSessionId: AGENT_SESSION_ID,
    },
    messages: [
      {
        id: 'm1',
        sessionId: SESSION_ID,
        role: 'user',
        content: 'First prompt',
        toolMetadata: null,
        createdAt: 1_000,
        sequence: 1,
      },
    ],
    hasMore: false,
    state: null,
  };
}

function renderView(resumeAgentSessionId: string | null, onAgentResumed = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  render(
    <WorkspaceChatView
      projectId="proj-1"
      sessionId={SESSION_ID}
      resumeAgentSessionId={resumeAgentSessionId}
      onAgentResumed={onAgentResumed}
    />,
    { wrapper: Wrapper }
  );
  return { onAgentResumed };
}

/** The composer textarea (the layout renders it once per breakpoint; the first is used). */
async function composer() {
  const [box] = await screen.findAllByPlaceholderText('Send a message...');
  if (!box) throw new Error('composer not rendered');
  return box;
}

async function sendFollowUp(text: string) {
  const box = await composer();
  fireEvent.change(box, { target: { value: text } });
  const [send] = screen.getAllByTitle('Send message (Ctrl+Enter)');
  if (!send) throw new Error('send button not rendered');
  fireEvent.click(send);
}

describe('WorkspaceChatView — follow-up after the agent session was stopped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetVirtuosoMock();
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    mocks.getChatSession.mockResolvedValue(sessionRead());
    mocks.getChatSessionState.mockResolvedValue({
      state: null,
      agentSessionId: AGENT_SESSION_ID,
      agentType: 'claude-code',
    });
    mocks.listChatMessages.mockResolvedValue({ messages: [], hasMore: false });
    mocks.sendFollowUpPrompt.mockResolvedValue({ status: 'queued' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('restarts the stopped agent session, then sends the prompt', async () => {
    const order: string[] = [];
    mocks.resumeChatSessionAgent.mockImplementation(async () => {
      order.push('resume');
      return { status: 'running' };
    });
    mocks.sendFollowUpPrompt.mockImplementation(async () => {
      order.push('send');
      return { status: 'queued' };
    });
    const { onAgentResumed } = renderView(AGENT_SESSION_ID);
    expect(await screen.findByText('First prompt')).toBeInTheDocument();

    await sendFollowUp('Carry on please');

    await waitFor(() => expect(order).toEqual(['resume', 'send']));
    expect(mocks.resumeChatSessionAgent).toHaveBeenCalledWith(
      'proj-1',
      SESSION_ID,
      AGENT_SESSION_ID
    );
    expect(mocks.sendFollowUpPrompt).toHaveBeenCalledWith('proj-1', SESSION_ID, 'Carry on please');
    expect(onAgentResumed).toHaveBeenCalledTimes(1);
  });

  it('does not send, and says so, when the restart fails', async () => {
    mocks.resumeChatSessionAgent.mockRejectedValue(new Error('Runtime is stopped'));
    renderView(AGENT_SESSION_ID);
    expect(await screen.findByText('First prompt')).toBeInTheDocument();

    await sendFollowUp('Carry on please');

    expect(
      await screen.findByText('Could not restart the agent: Runtime is stopped')
    ).toBeInTheDocument();
    expect(mocks.sendFollowUpPrompt).not.toHaveBeenCalled();
    // The text stays in the composer and no message is shown as sent.
    expect(await composer()).toHaveValue('Carry on please');
    expect(
      screen.queryByText('Carry on please', { selector: '[data-testid^="acp-message"]' })
    ).toBeNull();
  });

  it('control: a live agent session sends without a restart', async () => {
    renderView(null);
    expect(await screen.findByText('First prompt')).toBeInTheDocument();

    await sendFollowUp('Carry on please');

    await waitFor(() =>
      expect(mocks.sendFollowUpPrompt).toHaveBeenCalledWith('proj-1', SESSION_ID, 'Carry on please')
    );
    expect(mocks.resumeChatSessionAgent).not.toHaveBeenCalled();
  });
});
