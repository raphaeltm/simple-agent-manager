/**
 * Stop on a workspace linked to a project chat (every Instant and task workspace).
 *
 * The sessions row is keyed by the chat session, but `POST /agent-sessions/:id/stop`
 * looks up `agent_sessions.id`. These tests render the real workspace page and drive
 * the real Stop control, so they observe which id actually reaches the API.
 */
import type { AgentSession } from '@simple-agent-manager/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  getTerminalToken: vi.fn(),
  listWorkspaceEvents: vi.fn(),
  listAgentSessions: vi.fn(),
  listAgentSessionsLive: vi.fn(),
  stopAgentSession: vi.fn(),
  getChatSessionState: vi.fn(),
  listAgents: vi.fn(),
  getGitStatus: vi.fn(),
  getFileIndex: vi.fn(),
  getWorktrees: vi.fn(),
  getAgentSettings: vi.fn(),
}));

vi.mock('../../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));

vi.mock('../../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/api')>()),
  getWorkspace: mocks.getWorkspace,
  getTerminalToken: mocks.getTerminalToken,
  listWorkspaceEvents: mocks.listWorkspaceEvents,
  listAgentSessions: mocks.listAgentSessions,
  listAgentSessionsLive: mocks.listAgentSessionsLive,
  stopAgentSession: mocks.stopAgentSession,
  getChatSessionState: mocks.getChatSessionState,
  listAgents: mocks.listAgents,
  getGitStatus: mocks.getGitStatus,
  getFileIndex: mocks.getFileIndex,
  getWorktrees: mocks.getWorktrees,
  getAgentSettings: mocks.getAgentSettings,
  getTranscribeApiUrl: () => 'https://api.example.com/api/transcribe',
  getClientErrorsApiUrl: () => 'https://api.example.com/api/client-errors',
}));

vi.mock('@simple-agent-manager/terminal', () => ({
  Terminal: () => <div data-testid="terminal">terminal</div>,
  MultiTerminal: () => <div data-testid="multi-terminal">multi-terminal</div>,
}));

vi.mock('@simple-agent-manager/acp-client', () => ({
  useAcpMessages: () => ({
    processMessage: vi.fn(),
    items: [],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    availableCommands: [],
    addUserMessage: vi.fn(),
    clear: vi.fn(),
  }),
  useAcpSession: () => ({
    state: 'no_session',
    agentType: null,
    switchAgent: vi.fn(),
    connected: true,
    error: null,
    sendMessage: vi.fn(),
  }),
  AgentPanel: () => <div data-testid="agent-panel" />,
}));

// The transcript is not under test; its own suites cover it.
// The transcript is not under test; its own suites cover it. The stub exposes the resume
// target the page hands it, which is what a follow-up after Stop depends on.
vi.mock('../../../../src/pages/workspace/WorkspaceChatView', () => ({
  WorkspaceChatView: ({
    sessionId,
    resumeAgentSessionId,
  }: {
    sessionId: string;
    resumeAgentSessionId?: string | null;
  }) => (
    <div data-testid="workspace-chat-view" data-resume-agent-session={resumeAgentSessionId ?? ''}>
      {sessionId}
    </div>
  ),
}));

vi.mock('../../../../src/components/UserMenu', () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

vi.mock('../../../../src/config/features', () => ({
  useFeatureFlags: () => ({
    multiTerminal: false,
    conversationView: false,
    mobileOptimized: true,
    debugMode: false,
  }),
}));

import { Workspace } from '../../../../src/pages/workspace';
import { QueryTestWrapper } from '../../../test-utils/query-test-utils';

const CHAT_SESSION_ID = 'chat-0001';
const AGENT_SESSION_ID = 'agent-0001';

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ws-123',
    nodeId: 'node-1',
    name: 'Workspace A',
    displayName: 'Workspace A',
    repository: 'octo/repo',
    branch: 'main',
    status: 'running',
    vmSize: 'small',
    vmLocation: 'nbg1',
    vmIp: null,
    lastActivityAt: null,
    errorMessage: null,
    createdAt: '2026-02-08T00:00:00.000Z',
    updatedAt: '2026-02-08T00:00:00.000Z',
    url: 'https://ws-ws-123.example.com',
    ...overrides,
  };
}

function agentSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: AGENT_SESSION_ID,
    workspaceId: 'ws-123',
    status: 'running',
    label: 'Claude Code Chat',
    createdAt: '2026-02-08T00:10:00.000Z',
    updatedAt: '2026-02-08T00:10:00.000Z',
    ...overrides,
  };
}

/** A decoy that the old "latest in workspace" heuristic would have picked. */
const NEWER_UNRELATED_SESSION = agentSession({
  id: 'agent-9999',
  label: 'Other',
  createdAt: '2026-02-09T00:00:00.000Z',
  updatedAt: '2026-02-09T00:00:00.000Z',
});

function linkWorkspaceToChat() {
  mocks.getWorkspace.mockResolvedValue(
    workspace({ projectId: 'proj-1', chatSessionId: CHAT_SESSION_ID })
  );
  mocks.getChatSessionState.mockResolvedValue({
    state: null,
    agentSessionId: AGENT_SESSION_ID,
    agentType: 'claude-code',
  });
}

function setAgentSessions(sessions: AgentSession[]) {
  mocks.listAgentSessions.mockResolvedValue(sessions);
  mocks.listAgentSessionsLive.mockResolvedValue(sessions);
}

function renderWorkspace(initialEntry = '/workspaces/ws-123') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/workspaces/:id" element={<Workspace />} />
      </Routes>
    </MemoryRouter>,
    { wrapper: QueryTestWrapper }
  );
}

/** The sidebar's Sessions section (the tab strip has its own tablist). */
async function findSessionsSection() {
  const heading = await screen.findByRole('button', { name: /Sessions/ });
  const section = heading.closest('section') ?? heading.parentElement?.parentElement;
  if (!section) throw new Error('Sessions section not found');
  return section as HTMLElement;
}

describe('Workspace page: Stop on a chat-linked workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    mocks.getWorkspace.mockResolvedValue(workspace());
    mocks.getTerminalToken.mockResolvedValue({
      token: 'tok_123',
      expiresAt: '2026-02-08T01:00:00.000Z',
      workspaceUrl: 'https://ws-ws-123.example.com',
    });
    mocks.listWorkspaceEvents.mockResolvedValue({ events: [], nextCursor: null });
    setAgentSessions([]);
    mocks.stopAgentSession.mockResolvedValue(undefined);
    mocks.getGitStatus.mockResolvedValue({ staged: [], unstaged: [], untracked: [] });
    mocks.getFileIndex.mockResolvedValue([]);
    mocks.getWorktrees.mockResolvedValue({ worktrees: [] });
    mocks.getAgentSettings.mockResolvedValue({ model: null, permissionMode: 'default' });
    mocks.listAgents.mockResolvedValue({ agents: [] });
  });

  it("stops the chat's own agent session, not the chat session id", async () => {
    linkWorkspaceToChat();
    setAgentSessions([NEWER_UNRELATED_SESSION, agentSession()]);

    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Stop session Chat' }));

    await waitFor(() => {
      expect(mocks.stopAgentSession).toHaveBeenCalledWith('ws-123', AGENT_SESSION_ID);
    });
    expect(mocks.stopAgentSession).toHaveBeenCalledTimes(1);
    expect(mocks.getChatSessionState).toHaveBeenCalledWith(
      'proj-1',
      CHAT_SESSION_ID,
      expect.anything()
    );
  });

  it('after Stop, the chat view restarts the agent before its next prompt', async () => {
    linkWorkspaceToChat();
    setAgentSessions([agentSession()]);
    renderWorkspace('/workspaces/ws-123?view=conversation&sessionId=' + CHAT_SESSION_ID);

    const chatView = await screen.findByTestId('workspace-chat-view');
    await screen.findByRole('button', { name: 'Stop session Chat' });
    // Live agent: nothing to restart.
    expect(chatView).toHaveAttribute('data-resume-agent-session', '');

    // The stop route marks the agent session stopped; the page re-reads the list.
    setAgentSessions([agentSession({ status: 'stopped', stoppedAt: '2026-02-08T00:20:00.000Z' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Stop session Chat' }));

    await waitFor(() =>
      expect(screen.getByTestId('workspace-chat-view')).toHaveAttribute(
        'data-resume-agent-session',
        AGENT_SESSION_ID
      )
    );
    expect(mocks.stopAgentSession).toHaveBeenCalledWith('ws-123', AGENT_SESSION_ID);
    // The conversation stays open on the chat after Stop.
    expect(screen.getByTestId('workspace-chat-view')).toHaveTextContent(CHAT_SESSION_ID);
  });

  it('closing the linked chat tab also stops the agent session', async () => {
    linkWorkspaceToChat();
    setAgentSessions([agentSession()]);

    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Stop Chat' }));

    await waitFor(() => {
      expect(mocks.stopAgentSession).toHaveBeenCalledWith('ws-123', AGENT_SESSION_ID);
    });
  });

  it('offers no Stop when the chat agent session is sleeping, and says so', async () => {
    linkWorkspaceToChat();
    // A stale live host status from before the sleep must not override the real state.
    setAgentSessions([agentSession({ status: 'sleeping', hostStatus: 'ready' })]);

    renderWorkspace();

    // Liveness: the linked chat row rendered with its real status.
    const sessions = await findSessionsSection();
    expect(await within(sessions).findByText('sleeping')).toBeInTheDocument();
    expect(within(sessions).getByText('Chat')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop session Chat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop Chat' })).not.toBeInTheDocument();
    expect(mocks.stopAgentSession).not.toHaveBeenCalled();
  });

  it('offers no Stop while the chat has no agent session yet', async () => {
    linkWorkspaceToChat();
    mocks.getChatSessionState.mockResolvedValue({
      state: null,
      agentSessionId: null,
      agentType: null,
    });
    // A running session in the workspace that is not this chat's must not be targeted.
    setAgentSessions([NEWER_UNRELATED_SESSION]);

    renderWorkspace();

    const sessions = await findSessionsSection();
    expect(await within(sessions).findByText('Chat')).toBeInTheDocument();
    await waitFor(() => expect(mocks.getChatSessionState).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Stop session Chat' })).not.toBeInTheDocument();
    expect(mocks.stopAgentSession).not.toHaveBeenCalled();
  });

  it('control: a workspace without a linked chat stops its agent session by id', async () => {
    setAgentSessions([agentSession()]);

    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Stop session Claude Code Chat' }));

    await waitFor(() => {
      expect(mocks.stopAgentSession).toHaveBeenCalledWith('ws-123', AGENT_SESSION_ID);
    });
    expect(mocks.getChatSessionState).not.toHaveBeenCalled();
  });
});
