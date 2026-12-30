/**
 * After a refused Stop, the workspace page reads the machine again at once (ports, events, git
 * status, worktrees), not at the next poll tick. The machine reads here wait a minute between
 * ticks, so a read soon after the refusal can only come from the resume.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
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
  listWorkspacePorts: vi.fn(),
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
  listWorkspacePorts: mocks.listWorkspacePorts,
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

// The page itself polls every 20 ms, but the reads that go to the machine wait a minute between
// ticks. A read soon after a refused Stop can therefore only come from the resume, not a tick.
vi.mock('../../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/poll-intervals')>()),
  WORKSPACE_STATE_POLL_MS: 20,
  WORKSPACE_EVENTS_POLL_MS: 60_000,
  WORKSPACE_PORTS_POLL_MS: 60_000,
}));

// Git status waits a minute between polls as well.
vi.mock('../../../../src/pages/workspace/types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/pages/workspace/types')>()),
  GIT_STATUS_POLL_INTERVAL_MS: 60_000,
  GIT_STATUS_RETRY_DELAYS_MS: [300, 300],
}));

import { queryClient as appQueryClient } from '../../../../src/lib/query-client';
import { Workspace } from '../../../../src/pages/workspace';

const PORT_3000 = {
  port: 3000,
  address: '0.0.0.0',
  label: 'web',
  url: 'https://ws-ws-123--3000.example.com',
  detectedAt: '2026-02-08T00:00:00.000Z',
};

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

function ChatPageStub() {
  const { pathname } = useLocation();
  return <div data-testid="chat-page">{pathname}</div>;
}

/**
 * The app's own query defaults (fresh for 15 s), so a test sees what production does when a
 * query is turned back on with data that is still fresh. Retries stay off.
 */
function AppQueryWrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { ...appQueryClient.getDefaultOptions().queries, retry: false, gcTime: 0 },
        },
      })
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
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
    { wrapper: AppQueryWrapper }
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

async function pressStop() {
  const stop = await screen.findByRole('button', { name: 'Stop', exact: true });
  fireEvent.click(stop);
}

describe('Workspace page: reads of the machine resume at once after a refused Stop', () => {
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
    mocks.listWorkspacePorts.mockResolvedValue({ state: 'ready', ports: [PORT_3000] });
  });

  /** Far inside the minute between ticks, and loose enough for a loaded test machine. */
  const RESUME_WITHIN = { timeout: 3_000 };

  // Each test waits for several reads, each allowed 3-5 s on a loaded machine.
  const TEST_TIMEOUT_MS = 20_000;

  /**
   * Presses Stop, refuses it, and returns how many reads each reader had made just before the
   * refusal, so only a read made after it counts as the resume.
   */
  async function refuseStop() {
    const answer = deferred<never>();
    mocks.stopWorkspace.mockReturnValue(answer.promise);
    await pressStop();
    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());
    await wait(50);
    const before = {
      ports: mocks.listWorkspacePorts.mock.calls.length,
      events: mocks.listWorkspaceEvents.mock.calls.length,
      git: mocks.getGitStatus.mock.calls.length,
      worktrees: mocks.getWorktrees.mock.calls.length,
    };
    answer.reject(new Error('The machine is busy. Try again.'));
    expect(await screen.findByText('The machine is busy. Try again.')).toBeInTheDocument();
    return before;
  }

  it(
    'ports are read again at once, not at the next tick',
    async () => {
      renderWorkspace();
      expect(
        await screen.findByRole('link', { name: 'Open port 3000 (web)' }, { timeout: 5_000 })
      ).toBeInTheDocument();
      const readsBefore = (await refuseStop()).ports;
      await waitFor(
        () => expect(mocks.listWorkspacePorts.mock.calls.length).toBeGreaterThan(readsBefore),

        RESUME_WITHIN
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    'events are read again at once, not at the next tick',
    async () => {
      renderWorkspace();
      await waitFor(() => expect(mocks.listWorkspaceEvents).toHaveBeenCalled(), { timeout: 5_000 });
      const readsBefore = (await refuseStop()).events;
      await waitFor(
        () => expect(mocks.listWorkspaceEvents.mock.calls.length).toBeGreaterThan(readsBefore),

        RESUME_WITHIN
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    'git status and worktrees are read again at once, not at the next tick',
    async () => {
      renderWorkspace();
      await waitFor(() => expect(mocks.getGitStatus).toHaveBeenCalled(), { timeout: 5_000 });
      await waitFor(() => expect(mocks.getWorktrees).toHaveBeenCalled(), { timeout: 5_000 });
      const { git: gitBefore, worktrees: worktreesBefore } = await refuseStop();
      await waitFor(
        () => expect(mocks.getGitStatus.mock.calls.length).toBeGreaterThan(gitBefore),
        RESUME_WITHIN
      );
      await waitFor(
        () => expect(mocks.getWorktrees.mock.calls.length).toBeGreaterThan(worktreesBefore),

        RESUME_WITHIN
      );
    },
    TEST_TIMEOUT_MS
  );
});
