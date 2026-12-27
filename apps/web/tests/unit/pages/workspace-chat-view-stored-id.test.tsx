/**
 * The workspace page's chat records the stored row the server names for a send, as the project
 * chat does, so only that row replaces the optimistic one. Without it, an earlier message with the
 * same text arriving during the send (from a teammate, or another tab) took the optimistic row's
 * place, and the sent message vanished until its own row arrived.
 *
 * Driven through the real `WorkspaceChatView` composer and the real chat socket hook.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

const SESSION_ID = 'chat-repeat-1';
const PROMPT = 'continue';

vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'test-viewer' }));

function row(id: string, content: string, sequence: number) {
  return {
    id,
    sessionId: SESSION_ID,
    role: 'user',
    content,
    toolMetadata: null,
    createdAt: 1_000 + sequence,
    sequence,
  };
}

function sessionRead() {
  return {
    session: {
      id: SESSION_ID,
      workspaceId: 'ws-1',
      topic: 'Repeated message',
      status: 'active',
      messageCount: 1,
      createdAt: 1_000,
      endedAt: null,
      viewerAccess: 'owner',
    },
    messages: [row('m1', PROMPT, 1)],
    hasMore: false,
    state: null,
  };
}

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  render(<WorkspaceChatView projectId="proj-1" sessionId={SESSION_ID} />, { wrapper: Wrapper });
}

const promptBubbles = () =>
  screen.queryAllByTestId('acp-message-user').filter((el) => el.textContent === PROMPT);

function frame(message: ReturnType<typeof row>) {
  return {
    type: 'message.new',
    payload: {
      sessionId: SESSION_ID,
      messageId: message.id,
      role: message.role,
      content: message.content,
      toolMetadata: null,
      createdAt: message.createdAt,
      sequence: message.sequence,
      origin: null,
    },
  };
}

describe('WorkspaceChatView: a sent message the server named', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetVirtuosoMock();
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    mocks.getChatSession.mockResolvedValue(sessionRead());
    mocks.getChatSessionState.mockResolvedValue({
      state: null,
      agentSessionId: null,
      agentType: 'claude-code',
    });
    mocks.listChatMessages.mockResolvedValue({ messages: [], hasMore: false });
    mocks.sendFollowUpPrompt.mockResolvedValue({ status: 'queued', messageId: 'm3' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the message while an earlier one with the same text arrives, then swaps in its row', async () => {
    renderView();
    await waitFor(() => expect(promptBubbles()).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    const socket = FakeWebSocket.instances.at(-1)!;
    act(() => socket.open());

    const [box] = await screen.findAllByPlaceholderText('Send a message...');
    fireEvent.change(box!, { target: { value: PROMPT } });
    const [send] = screen.getAllByTitle('Send message (Ctrl+Enter)');
    fireEvent.click(send!);
    await waitFor(() => expect(mocks.sendFollowUpPrompt).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(promptBubbles()).toHaveLength(2));

    // A teammate's message with the same words, stored before this send, arrives late.
    await act(async () => socket.deliver(frame(row('m2', PROMPT, 2))));
    await waitFor(() => expect(promptBubbles()).toHaveLength(3));

    // The send's own row replaces the optimistic row: still three messages.
    await act(async () => socket.deliver(frame(row('m3', PROMPT, 3))));
    await waitFor(() => expect(promptBubbles()).toHaveLength(3));
  });

  it('keeps a failed send in the composer, not as a bubble, so a retry shows once', async () => {
    mocks.sendFollowUpPrompt.mockRejectedValueOnce(new Error('network down'));
    renderView();
    await waitFor(() => expect(promptBubbles()).toHaveLength(1));
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    const socket = FakeWebSocket.instances.at(-1)!;
    act(() => socket.open());

    const [box] = await screen.findAllByPlaceholderText('Send a message...');
    fireEvent.change(box!, { target: { value: PROMPT } });
    const [send] = screen.getAllByTitle('Send message (Ctrl+Enter)');
    fireEvent.click(send!);
    expect(await screen.findByText('Could not send the message: network down')).toBeInTheDocument();
    expect(promptBubbles()).toHaveLength(1);
    expect((box as HTMLTextAreaElement).value).toBe(PROMPT);

    // The retry succeeds; its stored row replaces its own optimistic row.
    fireEvent.click(send!);
    await waitFor(() => expect(mocks.sendFollowUpPrompt).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(promptBubbles()).toHaveLength(2));
    await act(async () => socket.deliver(frame(row('m3', PROMPT, 3))));
    await waitFor(() => expect(promptBubbles()).toHaveLength(2));
    expect(screen.queryByText('Could not send the message: network down')).toBeNull();
  });
});
