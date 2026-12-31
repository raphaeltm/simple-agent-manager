import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  getWorkspaceConnectionToken: vi.fn(),
  stopWorkspace: vi.fn(),
  restartWorkspace: vi.fn(),
  listWorkspaceEvents: vi.fn(),
  listAgentSessions: vi.fn(),
  createAgentSession: vi.fn(),
  stopAgentSession: vi.fn(),
  resumeAgentSession: vi.fn(),
  renameAgentSession: vi.fn(),
  updateWorkspace: vi.fn(),
  rebuildWorkspace: vi.fn(),
  listAgents: vi.fn(),
  getGitStatus: vi.fn(),
  getFileIndex: vi.fn(),
  getWorktrees: vi.fn(),
  createWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  getAgentSettings: vi.fn(),
  saveAgentSettings: vi.fn(),
  listAgentSessionsLive: vi.fn(),
  useAcpSession: vi.fn(),
  featureFlags: {
    conversationView: false,
    mobileOptimized: true,
    debugMode: false,
  },
}));

// `useQueryScope()` reads the authenticated identity, and every migrated query
// is keyed by it. Without a provider `useAuth` throws, so supply a stable identity.
vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  ApiClientError: class ApiClientError extends Error {
    code: string;
    status: number;

    constructor(code: string, message: string, status: number) {
      super(message);
      this.code = code;
      this.status = status;
      this.name = 'ApiClientError';
    }
  },
  getWorkspace: mocks.getWorkspace,
  getWorkspaceConnectionToken: mocks.getWorkspaceConnectionToken,
  stopWorkspace: mocks.stopWorkspace,
  restartWorkspace: mocks.restartWorkspace,
  listWorkspaceEvents: mocks.listWorkspaceEvents,
  listAgentSessions: mocks.listAgentSessions,
  createAgentSession: mocks.createAgentSession,
  stopAgentSession: mocks.stopAgentSession,
  resumeAgentSession: mocks.resumeAgentSession,
  renameAgentSession: mocks.renameAgentSession,
  updateWorkspace: mocks.updateWorkspace,
  rebuildWorkspace: mocks.rebuildWorkspace,
  listAgents: mocks.listAgents,
  getGitStatus: mocks.getGitStatus,
  getFileIndex: mocks.getFileIndex,
  getWorktrees: mocks.getWorktrees,
  createWorktree: mocks.createWorktree,
  removeWorktree: mocks.removeWorktree,
  getAgentSettings: mocks.getAgentSettings,
  saveAgentSettings: mocks.saveAgentSettings,
  listAgentSessionsLive: mocks.listAgentSessionsLive,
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
  useAcpSession: mocks.useAcpSession,
  AgentPanel: () => <div data-testid="agent-panel">agent-panel</div>,
}));

vi.mock('../../../src/components/UserMenu', () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

vi.mock('../../../src/config/features', () => ({
  useFeatureFlags: () => mocks.featureFlags,
}));

import { Workspace } from '../../../src/pages/workspace';
import { QueryTestWrapper } from '../../test-utils/query-test-utils';

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

function renderWorkspace(initialEntry = '/workspaces/ws-123', includeProbe = false) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/workspaces/:id"
          element={
            includeProbe ? (
              <>
                <Workspace />
                <LocationProbe />
              </>
            ) : (
              <Workspace />
            )
          }
        />
      </Routes>
    </MemoryRouter>,
    { wrapper: QueryTestWrapper }
  );
}

function setMobileViewport() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('Workspace page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.featureFlags.conversationView = false;
    mocks.featureFlags.mobileOptimized = true;
    mocks.featureFlags.debugMode = false;

    mocks.useAcpSession.mockReturnValue({
      state: 'no_session',
      agentType: null,
      switchAgent: vi.fn(),
      connected: true,
      error: null,
      sendMessage: vi.fn(),
    });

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

    mocks.getWorkspace.mockResolvedValue({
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
    });
    mocks.getWorkspaceConnectionToken.mockResolvedValue({
      token: 'tok_123',
      expiresAt: '2026-02-08T01:00:00.000Z',
      workspaceUrl: 'https://ws-ws-123.example.com',
    });
    mocks.listWorkspaceEvents.mockResolvedValue({ events: [], nextCursor: null });
    mocks.listAgentSessions.mockResolvedValue([]);
    mocks.listAgentSessionsLive.mockResolvedValue([]);
    mocks.updateWorkspace.mockResolvedValue({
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
    });
    mocks.getGitStatus.mockResolvedValue({ staged: [], unstaged: [], untracked: [] });
    mocks.getFileIndex.mockResolvedValue([]);
    mocks.getWorktrees.mockResolvedValue({
      worktrees: [
        {
          path: '/workspaces/repo',
          branch: 'main',
          headCommit: 'abc1234',
          isPrimary: true,
          isDirty: false,
          dirtyFileCount: 0,
        },
        {
          path: '/workspaces/repo-wt-feature-auth',
          branch: 'feature/auth',
          headCommit: 'def5678',
          isPrimary: false,
          isDirty: false,
          dirtyFileCount: 0,
        },
      ],
    });
    mocks.createWorktree.mockResolvedValue(undefined);
    mocks.removeWorktree.mockResolvedValue({ removed: '/workspaces/repo-wt-old' });
    mocks.resumeAgentSession.mockResolvedValue(undefined);
    mocks.renameAgentSession.mockResolvedValue(undefined);
    mocks.rebuildWorkspace.mockResolvedValue({
      workspaceId: 'ws-123',
      status: 'pending',
      message: 'Workspace rebuild started',
    });
    mocks.getAgentSettings.mockResolvedValue({ model: null, permissionMode: 'default' });
    mocks.listAgents.mockResolvedValue({
      agents: [
        {
          id: 'claude-code',
          name: 'Claude Code',
          description: 'Anthropic agent',
          supportsAcp: true,
          configured: true,
          credentialHelpUrl: 'https://example.com',
        },
      ],
    });
  });

  it('renders workspace detail and chat tools without terminal controls', async () => {
    renderWorkspace('/workspaces/ws-123');

    await waitFor(() => {
      expect(mocks.getWorkspace).toHaveBeenCalledWith('ws-123');
    });

    expect(await screen.findByText('Workspace A')).toBeInTheDocument();
    expect(screen.getByText('octo/repo@main')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Terminal/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create chat session' })).toBeInTheDocument();
    expect(screen.getByText(/Events/)).toBeInTheDocument();
  });

  it('opens old terminal view links as chat and keeps file and Git tools', async () => {
    renderWorkspace('/workspaces/ws-123?view=terminal');
    expect(await screen.findByText('No chats yet')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Terminal/ })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Browse files' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create chat session' }));
    expect(screen.queryByRole('button', { name: 'Terminal' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Claude Code' })).toBeInTheDocument();
  });

  it('treats recovery workspace status as active for workspace connections', async () => {
    mocks.getWorkspace.mockResolvedValue({
      id: 'ws-123',
      nodeId: 'node-1',
      name: 'Workspace A',
      displayName: 'Workspace A',
      repository: 'octo/repo',
      branch: 'main',
      status: 'recovery',
      vmSize: 'small',
      vmLocation: 'nbg1',
      vmIp: null,
      lastActivityAt: null,
      errorMessage: null,
      createdAt: '2026-02-08T00:00:00.000Z',
      updatedAt: '2026-02-08T00:00:00.000Z',
      url: 'https://ws-ws-123.example.com',
    });

    renderWorkspace('/workspaces/ws-123');

    expect(await screen.findByText('Recovery')).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.getWorkspaceConnectionToken).toHaveBeenCalledWith('ws-123');
    });
  });

  it('supports chat tab attach flow and updates workspace query string', async () => {
    const sessionData = {
      id: 'sess-1',
      workspaceId: 'ws-123',
      status: 'running',
      label: 'Claude Chat',
      createdAt: '2026-02-08T00:10:00.000Z',
      updatedAt: '2026-02-08T00:10:00.000Z',
    };
    mocks.listAgentSessions.mockResolvedValue([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValue([sessionData]);

    renderWorkspace('/workspaces/ws-123', true);

    await waitFor(() => {
      expect(mocks.listAgentSessions).toHaveBeenCalledWith('ws-123');
    });

    fireEvent.click(await screen.findByRole('tab', { name: 'Chat tab: Claude Chat' }));

    await waitFor(() => {
      const probe = screen.getByTestId('location-probe');
      expect(probe.textContent).toContain('/workspaces/ws-123?');
      expect(probe.textContent).toContain('view=conversation');
      expect(probe.textContent).toContain('sessionId=sess-1');
    });
  });

  it('stops active chat session when closing the chat tab', async () => {
    mocks.stopAgentSession.mockResolvedValue(undefined);
    const sessionData = {
      id: 'sess-tab',
      workspaceId: 'ws-123',
      status: 'running',
      label: 'Claude Code Chat',
      createdAt: '2026-02-08T00:10:00.000Z',
      updatedAt: '2026-02-08T00:10:00.000Z',
    };
    // Multiple mocks needed: loadWorkspaceState re-runs when workspace.status
    // changes and when connectionToken becomes available (live session fallback).
    mocks.listAgentSessions.mockResolvedValue([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValueOnce([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValueOnce([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValueOnce([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValueOnce([]);

    renderWorkspace('/workspaces/ws-123?view=conversation&sessionId=sess-tab', true);

    const stopBtn = await screen.findByRole('button', { name: 'Stop Claude Code Chat' });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(mocks.stopAgentSession).toHaveBeenCalledWith('ws-123', 'sess-tab');
    });

    await waitFor(() => {
      const probe = screen.getByTestId('location-probe');
      expect(probe.textContent).toContain('/workspaces/ws-123?');
      expect(probe.textContent).toContain('view=conversation');
      expect(probe.textContent).not.toContain('sessionId=');
    });
  });

  it('provides session-aware ACP URL resolver when a sessionId is selected', async () => {
    const sessionData = {
      id: 'sess-1',
      workspaceId: 'ws-123',
      status: 'running',
      label: 'Claude Chat',
      createdAt: '2026-02-08T00:10:00.000Z',
      updatedAt: '2026-02-08T00:10:00.000Z',
    };
    mocks.listAgentSessions.mockResolvedValue([sessionData]);
    mocks.listAgentSessionsLive.mockResolvedValue([sessionData]);

    renderWorkspace('/workspaces/ws-123?view=conversation&sessionId=sess-1');

    await waitFor(() => {
      expect(mocks.useAcpSession).toHaveBeenCalled();
    });

    await waitFor(() => {
      const resolvers = mocks.useAcpSession.mock.calls
        .map(([options]) => options?.resolveWsUrl)
        .filter((value): value is () => Promise<string | null> => typeof value === 'function');
      expect(resolvers.length).toBeGreaterThan(0);
    });

    const resolver = mocks.useAcpSession.mock.calls
      .map(([options]) => options?.resolveWsUrl)
      .find((value): value is () => Promise<string | null> => typeof value === 'function');

    expect(resolver).toBeDefined();
    const resolvedUrl = await resolver!();
    expect(resolvedUrl).toBeTruthy();
    expect(resolvedUrl!).toContain('sessionId=sess-1');
    expect(resolvedUrl!).not.toContain('takeover=');
    expect(mocks.getWorkspaceConnectionToken).toHaveBeenCalledWith('ws-123');
    await waitFor(() => {
      // ChatSession uses resolver mode, so wsUrl is intentionally null.
      const wsUrlValues = mocks.useAcpSession.mock.calls.map(([options]) => options?.wsUrl);
      expect(wsUrlValues.some((value) => value === null)).toBe(true);
    });
  });

  it('retries an initial connection failure and restores workspace tools', async () => {
    let resolveRetry!: (result: { token: string; expiresAt: string; workspaceUrl: string }) => void;
    const retry = new Promise<{ token: string; expiresAt: string; workspaceUrl: string }>(
      (resolve) => {
        resolveRetry = resolve;
      }
    );
    mocks.getWorkspaceConnectionToken
      .mockRejectedValueOnce(new Error('Temporary connection failure'))
      .mockReturnValueOnce(retry);
    renderWorkspace('/workspaces/ws-123');

    expect(await screen.findByText('Temporary connection failure')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Browse files' })).not.toBeInTheDocument();
    expect(mocks.getWorktrees).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry Connection' }));
    expect(await screen.findByRole('button', { name: 'Retry Connection' })).toBeDisabled();
    resolveRetry({
      token: 'retried-connection-token',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      workspaceUrl: 'https://ws-ws-123.example.com',
    });

    expect(await screen.findByRole('button', { name: 'Browse files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /View git changes/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Switch worktree/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.getWorktrees).toHaveBeenCalledWith(
        'https://ws-ws-123.example.com',
        'ws-123',
        'retried-connection-token',
        expect.any(AbortSignal)
      )
    );
    expect(screen.queryByText('Temporary connection failure')).not.toBeInTheDocument();
  });

  it('renames workspace from the sidebar using trimmed display name', async () => {
    mocks.updateWorkspace.mockResolvedValue({
      id: 'ws-123',
      nodeId: 'node-1',
      name: 'Workspace A',
      displayName: 'Renamed Workspace',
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
    });

    renderWorkspace('/workspaces/ws-123');

    await waitFor(() => {
      expect(mocks.getWorkspace).toHaveBeenCalledWith('ws-123');
    });

    const input = await screen.findByDisplayValue('Workspace A');
    fireEvent.change(input, { target: { value: '  Renamed Workspace  ' } });
    fireEvent.click(screen.getByRole('button', { name: /rename/i }));

    await waitFor(() => {
      expect(mocks.updateWorkspace).toHaveBeenCalledWith('ws-123', {
        displayName: 'Renamed Workspace',
      });
    });
    expect(await screen.findByDisplayValue('Renamed Workspace')).toBeInTheDocument();
  });

  it('retries initial git status fetch and updates the header badge when retry succeeds', async () => {
    mocks.getGitStatus.mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValueOnce({
      staged: [{ path: 'src/app.ts', status: 'M' }],
      unstaged: [],
      untracked: [],
    });

    renderWorkspace('/workspaces/ws-123');
    await screen.findByText('Workspace A');

    await waitFor(() => {
      expect(mocks.getGitStatus).toHaveBeenCalledTimes(2);
    });

    const gitButton = screen.getByRole('button', { name: 'View git changes' });
    expect(gitButton).toHaveTextContent('1');
  });

  it('marks git status as stale in the header when refresh fails', async () => {
    mocks.getGitStatus.mockRejectedValue(new Error('still failing'));

    renderWorkspace('/workspaces/ws-123');
    await screen.findByText('Workspace A');

    await waitFor(
      () => {
        expect(
          screen.getByRole('button', { name: 'View git changes (status may be stale)' })
        ).toBeInTheDocument();
      },
      { timeout: 5000 }
    );
  });

  it('uses the only configured agent when creating a chat session from the + menu', async () => {
    mocks.createAgentSession.mockResolvedValue({
      id: 'sess-new',
      workspaceId: 'ws-123',
      status: 'running',
      label: 'Claude Code 1',
      createdAt: '2026-02-08T00:12:00.000Z',
      updatedAt: '2026-02-08T00:12:00.000Z',
      stoppedAt: null,
      errorMessage: null,
    });

    renderWorkspace('/workspaces/ws-123');
    await screen.findByText('Workspace A');
    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Create chat session' })).not.toBeDisabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create chat session' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Claude Code' }));

    await waitFor(() => {
      expect(mocks.createAgentSession).toHaveBeenCalledWith('ws-123', {
        label: 'Claude Code 1',
        agentType: 'claude-code',
        worktreePath: undefined,
      });
    });
  });

  it('shows agent-specific chat options when multiple configured agents are available', async () => {
    mocks.listAgents.mockResolvedValue({
      agents: [
        {
          id: 'claude-code',
          name: 'Claude Code',
          description: 'Anthropic agent',
          supportsAcp: true,
          configured: true,
          credentialHelpUrl: 'https://example.com',
        },
        {
          id: 'openai-codex',
          name: 'Codex',
          description: 'OpenAI agent',
          supportsAcp: true,
          configured: true,
          credentialHelpUrl: 'https://example.com',
        },
      ],
    });
    mocks.createAgentSession.mockResolvedValue({
      id: 'sess-codex',
      workspaceId: 'ws-123',
      status: 'running',
      label: 'Codex 1',
      createdAt: '2026-02-08T00:12:00.000Z',
      updatedAt: '2026-02-08T00:12:00.000Z',
      stoppedAt: null,
      errorMessage: null,
    });

    renderWorkspace('/workspaces/ws-123');
    await screen.findByText('Workspace A');
    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Create chat session' })).not.toBeDisabled();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create chat session' }));

    expect(screen.queryByRole('button', { name: 'Terminal' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Claude Code' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));

    await waitFor(() => {
      expect(mocks.createAgentSession).toHaveBeenCalledWith('ws-123', {
        label: 'Codex 1',
        agentType: 'openai-codex',
        worktreePath: undefined,
      });
    });
  });

  it('restores active worktree from URL search params', async () => {
    renderWorkspace('/workspaces/ws-123?worktree=%2Fworkspaces%2Frepo-wt-feature-auth', true);

    await waitFor(
      () => {
        expect(mocks.getWorktrees).toHaveBeenCalledWith(
          'https://ws-ws-123.example.com',
          'ws-123',
          'tok_123',
          expect.any(AbortSignal)
        );
      },
      { timeout: 5_000 }
    );

    await waitFor(
      () => {
        expect(
          screen.getByRole('button', { name: /Switch worktree \(feature\/auth\)/i })
        ).toBeInTheDocument();
      },
      { timeout: 5_000 }
    );
    expect(screen.getByTestId('location-probe').textContent).toContain(
      'worktree=%2Fworkspaces%2Frepo-wt-feature-auth'
    );
  });

  it('clears stale files and git params when switching worktrees', async () => {
    renderWorkspace(
      '/workspaces/ws-123?worktree=%2Fworkspaces%2Frepo-wt-feature-auth&files=src%2Findex.ts&git=README.md',
      true
    );

    await waitFor(
      () => {
        expect(
          screen.getByRole('button', { name: /Switch worktree \(feature\/auth\)/i })
        ).toBeInTheDocument();
      },
      { timeout: 5_000 }
    );

    fireEvent.click(screen.getByRole('button', { name: /Switch worktree \(feature\/auth\)/i }));

    // Wait for the dropdown to render before clicking the worktree option
    await waitFor(
      () => {
        expect(screen.getByRole('button', { name: /^main \(primary\)/i })).toBeInTheDocument();
      },
      { timeout: 5_000 }
    );

    fireEvent.click(screen.getByRole('button', { name: /^main \(primary\)/i }));

    await waitFor(
      () => {
        const probe = screen.getByTestId('location-probe').textContent ?? '';
        expect(probe).not.toContain('files=');
        expect(probe).not.toContain('git=');
        expect(probe).not.toContain('worktree=');
      },
      { timeout: 5_000 }
    );
  });

  describe('orphaned session recovery', () => {
    it('shows orphaned sessions as tabs when hostStatus is alive but status is not running', async () => {
      // Live endpoint returns a session with status='stopped' but hostStatus='ready'
      mocks.listAgentSessionsLive.mockResolvedValue([
        {
          id: 'sess-orphan',
          workspaceId: 'ws-123',
          status: 'stopped',
          hostStatus: 'ready',
          label: 'Orphaned Chat',
          createdAt: '2026-02-08T00:10:00.000Z',
          updatedAt: '2026-02-08T00:10:00.000Z',
          stoppedAt: '2026-02-08T00:11:00.000Z',
        },
      ]);

      renderWorkspace('/workspaces/ws-123');

      // The orphaned session should appear as a tab
      await waitFor(() => {
        expect(screen.getByRole('tab', { name: 'Chat tab: Orphaned Chat' })).toBeInTheDocument();
      });

      // Should show the recovery banner
      expect(
        screen.getByText(/Recovered 1 hidden session still running on VM/)
      ).toBeInTheDocument();

      // Should auto-resume in DB
      await waitFor(() => {
        expect(mocks.resumeAgentSession).toHaveBeenCalledWith('ws-123', 'sess-orphan');
      });
    });

    it('dismisses orphaned sessions banner when dismiss is clicked', async () => {
      mocks.listAgentSessionsLive.mockResolvedValue([
        {
          id: 'sess-orphan',
          workspaceId: 'ws-123',
          status: 'stopped',
          hostStatus: 'ready',
          label: 'Orphaned Chat',
          createdAt: '2026-02-08T00:10:00.000Z',
          updatedAt: '2026-02-08T00:10:00.000Z',
        },
      ]);

      renderWorkspace('/workspaces/ws-123');

      await waitFor(() => {
        expect(screen.getByText(/Recovered.*hidden session/)).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss orphaned sessions banner' }));
      expect(screen.queryByText(/Recovered.*hidden session/)).not.toBeInTheDocument();
    });
  });

  describe('mobile sidebar menu', () => {
    it('does NOT show mobile menu button on desktop viewport', async () => {
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      expect(screen.queryByRole('button', { name: 'Open workspace menu' })).not.toBeInTheDocument();
    });

    it('shows mobile menu button on mobile viewport', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      expect(screen.getByRole('button', { name: 'Open workspace menu' })).toBeInTheDocument();
    });

    it('shows command palette button on mobile viewport', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      expect(
        await screen.findByRole('button', { name: 'Open command palette' })
      ).toBeInTheDocument();
    });

    it('opens command palette when mobile button is tapped', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      fireEvent.click(await screen.findByRole('button', { name: 'Open command palette' }));
      expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    });

    it('opens overlay with rename and events sections when menu button is clicked', async () => {
      mocks.listWorkspaceEvents.mockResolvedValue({
        events: [
          {
            id: 'evt-1',
            type: 'workspace.created',
            message: 'Workspace created',
            createdAt: '2026-02-08T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      });
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      // Wait for events to load (fetched from VM Agent after connection token is available)
      await waitFor(() => {
        expect(mocks.listWorkspaceEvents).toHaveBeenCalled();
      });

      // No overlay initially
      expect(screen.queryByRole('dialog', { name: 'Workspace menu' })).not.toBeInTheDocument();

      // Click the menu button
      fireEvent.click(screen.getByRole('button', { name: 'Open workspace menu' }));

      // Overlay should now be visible
      expect(screen.getByRole('dialog', { name: 'Workspace menu' })).toBeInTheDocument();

      // Should contain rename section
      expect(screen.getByDisplayValue('Workspace A')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /rename/i })).toBeInTheDocument();

      // Should contain events section (collapsed by default — header visible, content hidden)
      expect(screen.getByText(/Events/)).toBeInTheDocument();
    });

    it('closes overlay when close button is clicked', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      fireEvent.click(screen.getByRole('button', { name: 'Open workspace menu' }));
      expect(screen.getByRole('dialog', { name: 'Workspace menu' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Close workspace menu' }));
      expect(screen.queryByRole('dialog', { name: 'Workspace menu' })).not.toBeInTheDocument();
    });

    it('closes overlay when backdrop is clicked', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      fireEvent.click(screen.getByRole('button', { name: 'Open workspace menu' }));
      expect(screen.getByRole('dialog', { name: 'Workspace menu' })).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('mobile-menu-backdrop'));
      expect(screen.queryByRole('dialog', { name: 'Workspace menu' })).not.toBeInTheDocument();
    });

    it('closes overlay on Escape key press', async () => {
      setMobileViewport();
      renderWorkspace('/workspaces/ws-123');
      await screen.findByText('Workspace A');

      fireEvent.click(screen.getByRole('button', { name: 'Open workspace menu' }));
      expect(screen.getByRole('dialog', { name: 'Workspace menu' })).toBeInTheDocument();

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Workspace menu' })).not.toBeInTheDocument();
    });
  });
  it('drops a removed worktree from the list even when the refresh after it fails', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderWorkspace('/workspaces/ws-123');
    // The button names the loaded primary branch, and is disabled while a list read runs.
    const menu = await screen.findByRole(
      'button',
      { name: 'Switch worktree (main)' },
      { timeout: 5_000 }
    );
    await waitFor(() => expect(menu).toBeEnabled(), { timeout: 5_000 });
    fireEvent.click(menu);
    const remove = await screen.findByRole(
      'button',
      { name: 'Remove feature/auth' },
      { timeout: 5_000 }
    );

    // The machine removes it, then the read of the list that follows fails.
    mocks.getWorktrees.mockRejectedValue(new Error('machine unreachable'));
    const readsBefore = mocks.getWorktrees.mock.calls.length;
    fireEvent.click(remove);

    await waitFor(
      () =>
        expect(mocks.removeWorktree).toHaveBeenCalledWith(
          'https://ws-ws-123.example.com',
          'ws-123',
          'tok_123',
          '/workspaces/repo-wt-feature-auth',
          false
        ),
      { timeout: 5_000 }
    );
    await waitFor(() => expect(mocks.getWorktrees.mock.calls.length).toBeGreaterThan(readsBefore), {
      timeout: 5_000,
    });
    await waitFor(
      () => expect(screen.queryByRole('button', { name: 'Remove feature/auth' })).toBeNull(),
      { timeout: 5_000 }
    );
    // The primary worktree is still listed: the list was not emptied by the failed read.
    expect(screen.getByText('primary')).toBeInTheDocument();
    confirm.mockRestore();
  }, 20_000);
});
