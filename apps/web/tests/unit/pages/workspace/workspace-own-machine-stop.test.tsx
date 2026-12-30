/**
 * Workspace Stop that keeps the chat as a sleeping chat (a person's own machine).
 *
 * The API saves the chat and deletes the workspace row before it answers
 * `{ status: 'sleeping', chatSessionId }`. These tests render the real workspace page and press
 * its real Stop button, then check the page goes to the chat and never reads the deleted
 * workspace again, so no "Workspace not found" error can appear.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  getWorkspaceConnectionToken: vi.fn(),
  listWorkspaceEvents: vi.fn(),
  listAgentSessions: vi.fn(),
  listAgentSessionsLive: vi.fn(),
  stopAgentSession: vi.fn(),
  resumeChatSessionAgent: vi.fn(),
  getChatSessionState: vi.fn(),
  listAgents: vi.fn(),
  getGitStatus: vi.fn(),
  getFileIndex: vi.fn(),
  getWorktrees: vi.fn(),
  getAgentSettings: vi.fn(),
  stopWorkspace: vi.fn(),
}));

vi.mock('../../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));

vi.mock('../../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/api')>()),
  getWorkspace: mocks.getWorkspace,
  getWorkspaceConnectionToken: mocks.getWorkspaceConnectionToken,
  listWorkspaceEvents: mocks.listWorkspaceEvents,
  listAgentSessions: mocks.listAgentSessions,
  listAgentSessionsLive: mocks.listAgentSessionsLive,
  stopAgentSession: mocks.stopAgentSession,
  resumeChatSessionAgent: mocks.resumeChatSessionAgent,
  getChatSessionState: mocks.getChatSessionState,
  listAgents: mocks.listAgents,
  getGitStatus: mocks.getGitStatus,
  getFileIndex: mocks.getFileIndex,
  getWorktrees: mocks.getWorktrees,
  getAgentSettings: mocks.getAgentSettings,
  stopWorkspace: mocks.stopWorkspace,
  getTranscribeApiUrl: () => 'https://api.example.com/api/transcribe',
  getClientErrorsApiUrl: () => 'https://api.example.com/api/client-errors',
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

// The transcript is not under test; its own suites cover it. The stub exposes the restart
// the page hands it (what a follow-up after Stop depends on) and a button that runs it.
vi.mock('../../../../src/pages/workspace/WorkspaceChatView', async () => {
  const React = await import('react');
  return {
    WorkspaceChatView: ({
      sessionId,
      resumeAgent,
    }: {
      sessionId: string;
      resumeAgent?: (() => Promise<void>) | null;
    }) => {
      const [outcome, setOutcome] = React.useState('');
      return (
        <div
          data-testid="workspace-chat-view"
          data-can-resume={resumeAgent ? 'yes' : 'no'}
          data-resume-outcome={outcome}
        >
          {sessionId}
          {resumeAgent && (
            <button
              type="button"
              onClick={() =>
                void resumeAgent().then(
                  () => setOutcome('resumed'),
                  (err: Error) => setOutcome(`failed: ${err.message}`)
                )
              }
            >
              Run resume
            </button>
          )}
        </div>
      );
    },
  };
});

vi.mock('../../../../src/components/UserMenu', () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

vi.mock('../../../../src/config/features', () => ({
  useFeatureFlags: () => ({
    conversationView: false,
    mobileOptimized: true,
    debugMode: false,
  }),
}));

// Poll every 20 ms so a test can watch several ticks pass in real time.
vi.mock('../../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/poll-intervals')>()),
  WORKSPACE_STATE_POLL_MS: 20,
}));

import { Workspace } from '../../../../src/pages/workspace';
import { QueryTestWrapper } from '../../../test-utils/query-test-utils';

const POLL_TICKS_MS = 200; // ten poll intervals

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ws-123',
    nodeId: 'node-1',
    projectId: 'proj-1',
    chatSessionId: 'chat-0001',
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

const SLEEPING_ANSWER = {
  status: 'sleeping' as const,
  workspaceId: 'ws-123',
  chatSessionId: 'chat-0001',
  snapshotExpiresAt: '2026-02-15T00:00:00.000Z',
};

function ChatPageStub() {
  const { pathname } = useLocation();
  return <div data-testid="chat-page">{pathname}</div>;
}

function renderWorkspace() {
  return render(
    <MemoryRouter initialEntries={['/workspaces/ws-123']}>
      <Routes>
        <Route path="/workspaces/:id" element={<Workspace />} />
        <Route path="/projects/:projectId/chat/:sessionId" element={<ChatPageStub />} />
        <Route path="/dashboard" element={<div data-testid="dashboard-page" />} />
      </Routes>
    </MemoryRouter>,
    { wrapper: QueryTestWrapper }
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

async function pressStop() {
  const stop = await screen.findByRole('button', { name: 'Stop', exact: true });
  fireEvent.click(stop);
}

describe('Workspace page: Stop that keeps the chat as sleeping', () => {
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
    mocks.getWorkspaceConnectionToken.mockResolvedValue({
      token: 'tok_123',
      expiresAt: '2026-02-08T01:00:00.000Z',
      workspaceUrl: 'https://ws-ws-123.example.com',
    });
    mocks.listWorkspaceEvents.mockResolvedValue({ events: [], nextCursor: null });
    mocks.listAgentSessions.mockResolvedValue([]);
    mocks.listAgentSessionsLive.mockResolvedValue([]);
    mocks.getChatSessionState.mockResolvedValue({
      state: null,
      agentSessionId: null,
      agentType: null,
    });
    mocks.listAgents.mockResolvedValue({ agents: [] });
    mocks.getAgentSettings.mockResolvedValue(null);
    mocks.getGitStatus.mockResolvedValue({ staged: [], unstaged: [], untracked: [] });
    mocks.getFileIndex.mockResolvedValue({ files: [] });
    mocks.getWorktrees.mockResolvedValue({ worktrees: [] });
  });

  it('opens the chat, and never reads the deleted workspace again', async () => {
    mocks.stopWorkspace.mockResolvedValue(SLEEPING_ANSWER);
    renderWorkspace();
    await pressStop();

    expect(await screen.findByTestId('chat-page')).toHaveTextContent(
      '/projects/proj-1/chat/chat-0001'
    );
    expect(mocks.stopWorkspace).toHaveBeenCalledWith('ws-123');

    // The workspace row is gone: any further read would be a 404 shown as an error.
    mocks.getWorkspace.mockRejectedValue(new Error('Workspace not found'));
    const readsAtAnswer = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBe(readsAtAnswer);
    expect(screen.queryByText(/Workspace not found/)).not.toBeInTheDocument();
  });

  it('does not poll the workspace while Stop is still deleting it', async () => {
    const answer = deferred<typeof SLEEPING_ANSWER>();
    mocks.stopWorkspace.mockReturnValue(answer.promise);
    renderWorkspace();
    // Liveness: the page polls while the workspace runs, so a pause below is the guard at work.
    await waitFor(() => expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(2));
    await pressStop();
    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());

    // Mid-request: the API has already deleted the row but has not answered yet.
    mocks.getWorkspace.mockRejectedValue(new Error('Workspace not found'));
    await wait(30); // let a read that started before the press settle
    const readsDuringStop = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBe(readsDuringStop);
    expect(screen.queryByText(/Workspace not found/)).not.toBeInTheDocument();

    answer.resolve(SLEEPING_ANSWER);
    expect(await screen.findByTestId('chat-page')).toBeInTheDocument();
  });

  it('ignores a read that started before Stop and fails while Stop is pending', async () => {
    const answer = deferred<typeof SLEEPING_ANSWER>();
    mocks.stopWorkspace.mockReturnValue(answer.promise);
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    // Hold the next poll read open, so it is still in flight when Stop is pressed.
    let rejectHeld!: (err: Error) => void;
    const readsBefore = mocks.getWorkspace.mock.calls.length;
    mocks.getWorkspace.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectHeld = reject;
        })
    );
    await waitFor(() => expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(readsBefore));
    await pressStop();
    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());

    // Stop has ended the row; the held read now fails with a 404.
    rejectHeld(new Error('Workspace not found'));
    await wait(30);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Workspace not found/)).not.toBeInTheDocument();
    // Liveness: the workspace page is still rendered while Stop is pending.
    expect(screen.getAllByText('Workspace A').length).toBeGreaterThan(0);

    answer.resolve(SLEEPING_ANSWER);
    expect(await screen.findByTestId('chat-page')).toBeInTheDocument();
  });

  it('control: an ordinary Stop keeps the workspace page and shows it stopping', async () => {
    // As the API does: once Stop is accepted, the workspace reads back as stopping.
    mocks.stopWorkspace.mockImplementation(async () => {
      mocks.getWorkspace.mockResolvedValue(workspace({ status: 'stopping' }));
      return { status: 'stopping' };
    });
    renderWorkspace();
    await pressStop();

    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalledWith('ws-123'));
    expect(await screen.findAllByText(/Stopping/)).not.toHaveLength(0);
    expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument();
    // The page keeps reading the workspace, as it did before.
    const reads = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(reads);
  });

  it('keeps a refused Stop’s message on screen while the page keeps polling', async () => {
    const refusal =
      'This chat has no agent session to save, so it cannot be stopped and kept. To end it on ' +
      'your machine without keeping it, delete its workspace.';
    mocks.stopWorkspace.mockRejectedValue(new Error(refusal));
    renderWorkspace();
    await pressStop();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(refusal);
    // The workspace still runs, so the page polls it; those reads must not erase the message.
    const reads = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(reads);
    expect(screen.getByRole('alert')).toHaveTextContent(refusal);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears a refused Stop’s message when Stop is pressed again and succeeds', async () => {
    mocks.stopWorkspace.mockRejectedValueOnce(new Error('The machine is busy. Try again.'));
    renderWorkspace();
    await pressStop();
    expect(await screen.findByRole('alert')).toHaveTextContent('The machine is busy');

    mocks.stopWorkspace.mockResolvedValueOnce({ status: 'stopping' });
    await pressStop();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(mocks.stopWorkspace).toHaveBeenCalledTimes(2);
  });

  it('control: a failed poll read is cleared by the next successful one', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    // Poll reads fail while the page shows the workspace, then succeed again.
    mocks.getWorkspace.mockRejectedValue(new Error('Network hiccup'));
    await wait(POLL_TICKS_MS);
    expect(await screen.findByRole('alert')).toHaveTextContent('Network hiccup');
    mocks.getWorkspace.mockResolvedValue(workspace());
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('goes to the dashboard when the workspace names no project', async () => {
    mocks.getWorkspace.mockResolvedValue(workspace({ projectId: null }));
    mocks.stopWorkspace.mockResolvedValue(SLEEPING_ANSWER);
    renderWorkspace();
    await pressStop();
    expect(await screen.findByTestId('dashboard-page')).toBeInTheDocument();
  });
});
