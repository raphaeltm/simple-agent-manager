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

// Poll every 20 ms so a test can watch several ticks pass in real time. Ports and events poll the
// machine itself on the same short interval, so a tick falls due many times while Stop waits.
vi.mock('../../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/poll-intervals')>()),
  WORKSPACE_STATE_POLL_MS: 20,
  WORKSPACE_EVENTS_POLL_MS: 20,
  WORKSPACE_PORTS_POLL_MS: 20,
}));

// Git status polls every 20 ms too. A failed read retries after 2 s, long enough for a test to
// press Stop while that retry is still waiting.
vi.mock('../../../../src/pages/workspace/types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/pages/workspace/types')>()),
  GIT_STATUS_POLL_INTERVAL_MS: 20,
  GIT_STATUS_RETRY_DELAYS_MS: [2_000, 2_000],
}));

import { ApiClientError } from '../../../../src/lib/api/client';
import { Workspace } from '../../../../src/pages/workspace';
import { QueryTestWrapper } from '../../../test-utils/query-test-utils';

const POLL_TICKS_MS = 200; // ten poll intervals
// For tests that sit out both git status retry delays (2 s each).
const LONG_TEST_MS = 15_000;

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

function renderWorkspace(entry = '/workspaces/ws-123') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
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
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

/**
 * The page's error banner, found by its Dismiss button. The chat view can show a second alert
 * ("Connecting workspace tools…") depending on timing, so a bare alert role is ambiguous.
 */
async function findErrorBanner() {
  const dismiss = await screen.findByRole('button', { name: 'Dismiss error' });
  return dismiss.closest('[role="alert"]') as HTMLElement;
}
function queryErrorBanner() {
  return screen.queryByRole('button', { name: 'Dismiss error' })?.closest('[role="alert"]') ?? null;
}

async function pressStop() {
  const stop = await screen.findByRole('button', { name: 'Stop', exact: true });
  fireEvent.click(stop);
}

describe('Workspace page: Stop that keeps the chat as sleeping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A test may leave Stop answering with a promise that never settles.
    mocks.stopWorkspace.mockReset();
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

  it('opens the chat, and never reads the deleted workspace again', async () => {
    mocks.stopWorkspace.mockResolvedValue(SLEEPING_ANSWER);
    renderWorkspace();
    await pressStop();

    expect(await screen.findByTestId('chat-page', {}, { timeout: 5_000 })).toHaveTextContent(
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
    expect(queryErrorBanner()).toBeNull();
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

    expect(await findErrorBanner()).toHaveTextContent(refusal);
    // The workspace still runs, so the page polls it; those reads must not erase the message.
    const reads = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(reads);
    expect(queryErrorBanner()).toHaveTextContent(refusal);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(queryErrorBanner()).toBeNull();
  });

  describe('reads of the machine itself while Stop waits', () => {
    /**
     * Presses Stop and leaves it waiting. `atPress` is how many reads `reader` had made when Stop
     * was sent, so any later read, even one fired by the pause itself, is counted.
     */
    async function pressStopAndWait(reader: { mock: { calls: unknown[] } }, onSend?: () => void) {
      const answer = deferred<never>();
      let atPress = -1;
      mocks.stopWorkspace.mockImplementation(() => {
        atPress = reader.mock.calls.length;
        onSend?.();
        return answer.promise;
      });
      await pressStop();
      await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());
      return {
        atPress,
        reject: () => answer.reject(new Error('The machine is busy. Try again.')),
      };
    }

    /** A read that rejects as fetch does when its signal is aborted, and records that signal. */
    function heldReadRejectingOnAbort(signalIndex: number) {
      const signals: (AbortSignal | undefined)[] = [];
      const impl = (...args: unknown[]) => {
        const signal = args[signalIndex] as AbortSignal | undefined;
        signals.push(signal);
        return new Promise<never>((_resolve, rejectRead) => {
          signal?.addEventListener('abort', () =>
            rejectRead(new DOMException('The operation was aborted.', 'AbortError'))
          );
        });
      };
      return { impl, signals };
    }

    async function refuse(reject: () => void) {
      reject();
      expect(await screen.findByText('The machine is busy. Try again.')).toBeInTheDocument();
    }

    it('ports: no read while Stop waits, the ports shown stay, and a refusal reads them again', async () => {
      renderWorkspace();
      expect(
        await screen.findByRole('link', { name: 'Open port 3000 (web)' }, { timeout: 5_000 })
      ).toBeInTheDocument();
      // Liveness: ports are being polled before the press.
      await waitFor(() => expect(mocks.listWorkspacePorts.mock.calls.length).toBeGreaterThan(2));
      const { atPress: readsAtPress, reject } = await pressStopAndWait(mocks.listWorkspacePorts);

      await wait(POLL_TICKS_MS);
      expect(mocks.listWorkspacePorts.mock.calls.length).toBe(readsAtPress);
      expect(screen.getByRole('link', { name: 'Open port 3000 (web)' })).toBeInTheDocument();

      await refuse(reject);
      await waitFor(() =>
        expect(mocks.listWorkspacePorts.mock.calls.length).toBeGreaterThan(readsAtPress)
      );
      expect(screen.getByRole('link', { name: 'Open port 3000 (web)' })).toBeInTheDocument();
    });

    it('events: no read while Stop waits, and a refusal reads them again', async () => {
      renderWorkspace();
      await waitFor(() => expect(mocks.listWorkspaceEvents.mock.calls.length).toBeGreaterThan(2));
      const { atPress: readsAtPress, reject } = await pressStopAndWait(mocks.listWorkspaceEvents);

      await wait(POLL_TICKS_MS);
      expect(mocks.listWorkspaceEvents.mock.calls.length).toBe(readsAtPress);

      await refuse(reject);
      await waitFor(() =>
        expect(mocks.listWorkspaceEvents.mock.calls.length).toBeGreaterThan(readsAtPress)
      );
    });

    it('git status: no poll while Stop waits, the change count shown stays, and a refusal reads it again', async () => {
      mocks.getGitStatus.mockResolvedValue({
        staged: [],
        unstaged: [
          { path: 'a.ts', status: 'M' },
          { path: 'b.ts', status: 'M' },
        ],
        untracked: [],
      });
      renderWorkspace();
      const gitButton = await screen.findByRole(
        'button',
        { name: 'View git changes' },
        { timeout: 5_000 }
      );
      await waitFor(() => expect(gitButton).toHaveTextContent('2'));
      await waitFor(() => expect(mocks.getGitStatus.mock.calls.length).toBeGreaterThan(2));
      const { atPress: readsAtPress, reject } = await pressStopAndWait(mocks.getGitStatus);

      await wait(POLL_TICKS_MS);
      expect(mocks.getGitStatus.mock.calls.length).toBe(readsAtPress);
      expect(screen.getByRole('button', { name: 'View git changes' })).toHaveTextContent('2');

      await refuse(reject);
      await waitFor(() =>
        expect(mocks.getGitStatus.mock.calls.length).toBeGreaterThan(readsAtPress)
      );
    });

    it(
      'git status: a retry still waiting when Stop is pressed is not made',
      async () => {
        // Every read fails, so each read schedules a retry 2 s later.
        mocks.getGitStatus.mockRejectedValue(new Error('Git status failed'));
        renderWorkspace();
        await waitFor(() => expect(mocks.getGitStatus).toHaveBeenCalled(), { timeout: 5_000 });
        const readTimes: number[] = [];
        mocks.getGitStatus.mockImplementation(async () => {
          readTimes.push(Date.now());
          throw new Error('Git status failed');
        });
        await wait(100);
        const { atPress: readsAtPress } = await pressStopAndWait(mocks.getGitStatus);
        // The last read failed under 2 s before the press, so its retry was still waiting.
        expect(Date.now() - (readTimes.at(-1) ?? 0)).toBeLessThan(2_000);

        await wait(4_500); // past both retry delays
        expect(mocks.getGitStatus.mock.calls.length).toBe(readsAtPress);
      },
      LONG_TEST_MS
    );

    it(
      'git status: a read in flight is cancelled, not retried, and does not mark the status stale',
      async () => {
        // Every read stays open until it is cancelled.
        const held = heldReadRejectingOnAbort(4);
        mocks.getGitStatus.mockImplementation(held.impl);
        renderWorkspace();
        await screen.findByRole('button', { name: 'View git changes' }, { timeout: 5_000 });
        await waitFor(() => expect(held.signals.length).toBeGreaterThan(0));
        await wait(100); // let the page settle on its latest read
        let openWhenSent = false;
        const { atPress: readsAtPress } = await pressStopAndWait(mocks.getGitStatus, () => {
          openWhenSent = held.signals.at(-1)?.aborted === false;
        });
        const latest = held.signals[readsAtPress - 1];
        // The latest read was open when Stop was sent, and Stop cancelled it.
        expect(openWhenSent).toBe(true);
        await waitFor(() => expect(latest?.aborted).toBe(true));

        await wait(4_500); // past both retry delays and many poll intervals
        expect(mocks.getGitStatus.mock.calls.length).toBe(readsAtPress);
        expect(
          screen.queryByRole('button', { name: 'View git changes (status may be stale)' })
        ).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'View git changes' })).toBeInTheDocument();
      },
      LONG_TEST_MS
    );

    it('worktrees: a read in flight is cancelled, none is made while Stop waits, and a refusal reads them again', async () => {
      const held = heldReadRejectingOnAbort(3);
      mocks.getWorktrees.mockImplementationOnce(held.impl);
      renderWorkspace();
      await waitFor(() => expect(held.signals).toHaveLength(1), { timeout: 5_000 });
      const { atPress: readsAtPress, reject } = await pressStopAndWait(mocks.getWorktrees);
      // Worktrees are not polled: the held read is the only one, and it is cancelled.
      expect(readsAtPress).toBe(1);
      await waitFor(() => expect(held.signals[0]?.aborted).toBe(true));

      await wait(POLL_TICKS_MS);
      expect(mocks.getWorktrees.mock.calls.length).toBe(readsAtPress);

      await refuse(reject);
      await waitFor(() =>
        expect(mocks.getWorktrees.mock.calls.length).toBeGreaterThan(readsAtPress)
      );
    });
  });

  it('keeps a refused Stop’s message through a failed poll read and the successful one after it', async () => {
    const refusal = 'The machine is busy. Try again.';
    mocks.stopWorkspace.mockRejectedValue(new Error(refusal));
    renderWorkspace();
    await pressStop();
    expect(await findErrorBanner()).toHaveTextContent(refusal);

    // A poll read fails while the refusal is on screen...
    mocks.getWorkspace.mockRejectedValue(new Error('Network hiccup'));
    const failedReads = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(failedReads);
    expect(queryErrorBanner()).toHaveTextContent(refusal);

    // ...and the next one succeeds; neither replaces nor clears the refusal.
    mocks.getWorkspace.mockResolvedValue(workspace());
    const goodReads = mocks.getWorkspace.mock.calls.length;
    await wait(POLL_TICKS_MS);
    expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(goodReads);
    expect(queryErrorBanner()).toHaveTextContent(refusal);
    expect(screen.getByRole('button', { name: 'Stop', exact: true })).toBeInTheDocument();
  });

  it('a refused Stop’s message gives way once the workspace is gone', async () => {
    mocks.stopWorkspace.mockRejectedValue(new Error('Delete its workspace instead.'));
    renderWorkspace();
    await pressStop();
    expect(await findErrorBanner()).toHaveTextContent('Delete its workspace instead.');
    // The person deletes it elsewhere; the next poll reads a 404.
    mocks.getWorkspace.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Workspace not found', 404)
    );
    await waitFor(() => expect(queryErrorBanner()).toHaveTextContent('Workspace not found'));
  });

  it('a failed read shows its own reason, and a later one replaces it', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    mocks.getWorkspace.mockRejectedValue(new Error('First reason'));
    await waitFor(() => expect(queryErrorBanner()).toHaveTextContent('First reason'));
    mocks.getWorkspace.mockRejectedValue(new Error('Second reason'));
    await waitFor(() => expect(queryErrorBanner()).toHaveTextContent('Second reason'));
  });

  it('shows a failed read’s reason when another read succeeds in the same moment', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    mocks.getWorkspace.mockRejectedValue(new Error('First reason'));
    await waitFor(() => expect(queryErrorBanner()).toHaveTextContent('First reason'));
    // Two poll reads are in flight together; any later one never answers.
    const good = deferred<ReturnType<typeof workspace>>();
    const bad = deferred<never>();
    const readsBefore = mocks.getWorkspace.mock.calls.length;
    mocks.getWorkspace
      .mockReturnValue(new Promise(() => {}))
      .mockReturnValueOnce(good.promise)
      .mockReturnValueOnce(bad.promise);
    await waitFor(() =>
      expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThanOrEqual(readsBefore + 2)
    );
    // Both answers land before the page draws again.
    await act(async () => {
      good.resolve(workspace());
      await good.promise;
      await Promise.resolve();
      bad.reject(new Error('Second reason'));
      await bad.promise.catch(() => {});
    });
    expect(queryErrorBanner()).toHaveTextContent('Second reason');
  });

  it('keeps a refused Stop’s message when a read fails in the same moment', async () => {
    const answer = deferred<never>();
    mocks.stopWorkspace.mockReturnValue(answer.promise);
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    // Hold a poll read open, so it is in flight when Stop is pressed.
    const held = deferred<never>();
    const readsBefore = mocks.getWorkspace.mock.calls.length;
    mocks.getWorkspace.mockReturnValue(held.promise);
    await waitFor(() => expect(mocks.getWorkspace.mock.calls.length).toBeGreaterThan(readsBefore));
    await pressStop();
    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());
    // Both answers land before the page draws again.
    await act(async () => {
      answer.reject(new Error('The machine is busy. Try again.'));
      await answer.promise.catch(() => {});
      await Promise.resolve();
      held.reject(new Error('Network hiccup'));
      await held.promise.catch(() => {});
    });
    expect(await findErrorBanner()).toHaveTextContent('The machine is busy. Try again.');
  });

  it('a worktrees read that fails after a refused Stop keeps the worktrees shown', async () => {
    mocks.getWorktrees.mockResolvedValue({
      worktrees: [
        {
          path: '/ws',
          branch: 'main',
          headCommit: 'abc1234',
          isPrimary: true,
          isDirty: false,
          dirtyFileCount: 0,
        },
        {
          path: '/ws-feature',
          branch: 'feature-x',
          headCommit: 'def5678',
          isPrimary: false,
          isDirty: false,
          dirtyFileCount: 0,
        },
      ],
    });
    renderWorkspace('/workspaces/ws-123?worktree=%2Fws-feature');
    expect(
      await screen.findByText('Worktree: feature-x', {}, { timeout: 5_000 })
    ).toBeInTheDocument();

    // The machine is unreachable, which is also why Stop is refused.
    mocks.getWorktrees.mockRejectedValue(new Error('machine unreachable'));
    const readsBefore = mocks.getWorktrees.mock.calls.length;
    const answer = deferred<never>();
    mocks.stopWorkspace.mockReturnValue(answer.promise);
    await pressStop();
    await waitFor(() => expect(mocks.stopWorkspace).toHaveBeenCalled());
    // While Stop waits, the worktree shown stays.
    await wait(POLL_TICKS_MS);
    expect(screen.getByText('Worktree: feature-x')).toBeInTheDocument();
    answer.reject(new Error('The machine is busy. Try again.'));
    expect(await screen.findByText('The machine is busy. Try again.')).toBeInTheDocument();
    // The resume read happened and failed, and the list is still shown.
    await waitFor(() => expect(mocks.getWorktrees.mock.calls.length).toBeGreaterThan(readsBefore));
    await wait(50);
    expect(screen.getByText('Worktree: feature-x')).toBeInTheDocument();
  });

  it('clears a refused Stop’s message when Stop is pressed again and succeeds', async () => {
    mocks.stopWorkspace.mockRejectedValueOnce(new Error('The machine is busy. Try again.'));
    renderWorkspace();
    await pressStop();
    expect(await findErrorBanner()).toHaveTextContent('The machine is busy');

    mocks.stopWorkspace.mockResolvedValueOnce({ status: 'stopping' });
    await pressStop();
    await waitFor(() => expect(queryErrorBanner()).toBeNull());
    expect(mocks.stopWorkspace).toHaveBeenCalledTimes(2);
  });

  it('control: a failed poll read is cleared by the next successful one', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Stop', exact: true });
    // Poll reads fail while the page shows the workspace, then succeed again.
    mocks.getWorkspace.mockRejectedValue(new Error('Network hiccup'));
    await wait(POLL_TICKS_MS);
    expect(await findErrorBanner()).toHaveTextContent('Network hiccup');
    mocks.getWorkspace.mockResolvedValue(workspace());
    await waitFor(() => expect(queryErrorBanner()).toBeNull());
  });

  it('goes to the dashboard when the workspace names no project', async () => {
    mocks.getWorkspace.mockResolvedValue(workspace({ projectId: null }));
    mocks.stopWorkspace.mockResolvedValue(SLEEPING_ANSWER);
    renderWorkspace();
    await pressStop();
    expect(await screen.findByTestId('dashboard-page')).toBeInTheDocument();
  });
});
