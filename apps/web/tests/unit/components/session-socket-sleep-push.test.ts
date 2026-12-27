/**
 * An open chat must learn that the server put its session to sleep.
 *
 * Staging (PR #2627, D8): the chat was open and active, the server slept it, and the tab
 * kept an active composer for minutes. A connected active session does not poll; it relies
 * on the socket, and the socket dropped the `status` the DO pushes in `session.updated`
 * (`applySessionSleep`). The user's next message then went out as an ordinary prompt
 * instead of a wake, so the wake banner never appeared for the second wake.
 *
 * These tests drive the real socket hook through a fake `WebSocket` and push the exact frame
 * the DO broadcasts (`{ type, payload }`).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  getSessionAccess: vi.fn(),
  startVerifyDecayTimer: vi.fn(),
  stopVerifyDecayTimer: vi.fn(),
}));

const harness = vi.hoisted(() => () => import('../helpers/session-lifecycle-mocks'));
vi.mock('../../../src/lib/api', async (importOriginal) =>
  (await harness()).lifecycleApiMock(importOriginal, {
    getChatSession: mocks.getChatSession,
    listChatMessages: mocks.listChatMessages,
    getSessionAccess: mocks.getSessionAccess,
  })
);
vi.mock('../../../src/components/AuthProvider', async () => (await harness()).authMock());
vi.mock('../../../src/hooks/useQueryScope', async () => (await harness()).queryScopeMock());
vi.mock('../../../src/hooks/useTokenRefresh', async () => (await harness()).tokenRefreshMock());
vi.mock('../../../src/hooks/useWorkspacePorts', async () => (await harness()).workspacePortsMock());
vi.mock('../../../src/components/project-message-view/useActivityVerifyTimer', async () =>
  (await harness()).activityVerifyTimerMock(mocks.startVerifyDecayTimer, mocks.stopVerifyDecayTimer)
);
vi.mock('../../../src/components/project-message-view/useConnectionRecovery', async () =>
  (await harness()).connectionRecoveryMock()
);
vi.mock('../../../src/components/project-message-view/types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/project-message-view/types')>()),
  // Keep the fallback poll out: the push alone must move the tab, as on staging.
  CHAT_FALLBACK_POLL_MS: 600_000,
}));

import { useSessionLifecycle } from '../../../src/components/project-message-view/useSessionLifecycle';
import type { ChatMessageResponse, ChatSessionResponse } from '../../../src/lib/api';
import { FakeWebSocket } from '../helpers/fake-websocket';

const reply: ChatMessageResponse = {
  id: 'm1',
  sessionId: 'sess-1',
  role: 'assistant',
  content: 'pong',
  toolMetadata: null,
  createdAt: 1000,
  sequence: 1000,
};

interface DetailOptions {
  status?: string;
  topic?: string;
  agentCompletedAt?: number | null;
  wake?: { attemptId: string; phase: string } | null;
  messages?: ChatMessageResponse[];
  task?: ChatSessionResponse['task'];
}

function detail({
  status = 'active',
  topic = 'T',
  agentCompletedAt = null,
  wake = null,
  messages = [reply],
  task,
}: DetailOptions = {}) {
  const session = {
    id: 'sess-1',
    workspaceId: 'ws-1',
    topic,
    status,
    messageCount: 1,
    startedAt: 0,
    endedAt: null,
    createdAt: 0,
    agentCompletedAt,
    viewerAccess: 'owner',
    task,
  } as ChatSessionResponse;
  return {
    session,
    messages,
    hasMore: false,
    state: {
      activity: 'idle',
      activityAt: 0,
      statusError: null,
      currentPlan: null,
      planUpdatedAt: null,
      promptStartedAt: null,
      agentType: null,
      lastStopReason: null,
      ...(wake
        ? { recoveryStatus: 'waking', wakeAttemptId: wake.attemptId, wakePhase: wake.phase }
        : {}),
    },
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function sessionUpdated(payload: Record<string, unknown>) {
  return { type: 'session.updated', payload: { sessionId: 'sess-1', ...payload } };
}

describe('server-side sleep pushed to an open chat', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  beforeEach(() => {
    vi.clearAllMocks();
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Reset, not just clear: a queued one-shot read left by one test must not leak into the next.
    mocks.getChatSession.mockReset();
    mocks.getChatSession.mockResolvedValue(detail());
    mocks.listChatMessages.mockResolvedValue({ messages: [], hasMore: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function renderConnected() {
    const view = renderHook(() => useSessionLifecycle('proj-1', 'sess-1', false), { wrapper });
    await waitFor(() => expect(view.result.current.messages.map((m) => m.id)).toEqual(['m1']));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    // Liveness: the tab really is showing a live, active chat before the push.
    expect(view.result.current.sessionState).toBe('active');
    return { ...view, socket };
  }

  it('shows the chat as sleeping and closes the socket when the DO pushes the sleep', async () => {
    const { result, socket } = await renderConnected();
    // What the server returns once the session has slept.
    mocks.getChatSession.mockResolvedValue(detail({ status: 'sleeping' }));

    act(() => socket.deliver(sessionUpdated({ status: 'sleeping' })));

    await waitFor(() => expect(result.current.sessionState).toBe('sleeping'));
    // The socket is gated on an active (or waking) session, so a slept chat lets go of it;
    // with `sleeping` as its state, the composer offers to wake the agent.
    await waitFor(() => expect(socket.readyState).toBe(FakeWebSocket.CLOSED));
    // The transcript is still on screen.
    expect(result.current.messages.map((m) => m.id)).toEqual(['m1']);
  });

  it('shows a woken chat as active at once, then catches up on the rest of the session', async () => {
    // A wake in flight in this tab: the chat is sleeping, the previous turn completed, and
    // the socket is open because the wake is waking.
    mocks.getChatSession.mockResolvedValueOnce(
      detail({
        status: 'sleeping',
        agentCompletedAt: 900,
        wake: { attemptId: '01WAKEATTEMPT', phase: 'agent_session' },
      })
    );
    const view = renderHook(() => useSessionLifecycle('proj-1', 'sess-1', false), { wrapper });
    const { result } = view;
    await waitFor(() => expect(result.current.isWaking).toBe(true));
    expect(result.current.sessionState).toBe('sleeping');
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    // Finish the independent post-subscription state read before testing the status push.
    await waitFor(() => expect(mocks.getChatSession).toHaveBeenCalledTimes(2));

    // The reconcile read is held open so the pushed state alone can be observed.
    const reconcileRead = deferred<ReturnType<typeof detail>>();
    mocks.getChatSession.mockReturnValueOnce(reconcileRead.promise);
    const callsBefore = mocks.getChatSession.mock.calls.length;

    // `wakeSession` pushes the new status; on the server it also cleared agent_completed_at.
    act(() => socket.deliver(sessionUpdated({ status: 'active', workspaceId: 'ws-2' })));

    // Not `idle`: the previous turn's completion must not survive the wake.
    await waitFor(() => expect(result.current.sessionState).toBe('active'));
    expect(result.current.session?.agentCompletedAt).toBeNull();
    expect(result.current.session?.workspaceId).toBe('ws-2');
    await waitFor(() => expect(mocks.getChatSession.mock.calls.length).toBe(callsBefore + 1));

    await act(async () => {
      reconcileRead.resolve(detail({ status: 'active', topic: 'Caught up' }));
      await reconcileRead.promise;
    });

    // Fields the push did not carry arrive from the reconcile read.
    await waitFor(() => expect(result.current.session?.topic).toBe('Caught up'));
    expect(result.current.sessionState).toBe('active');
  });

  /**
   * Staging, 2026-12-27: a chat woke on another machine, its agent refused the old session, and
   * the server marked the chat failed for a few seconds before it started a fresh agent. The open
   * page said "This session has ended" until it was reloaded.
   */
  async function renderWaking() {
    const waking = { attemptId: '01WAKEATTEMPT', phase: 'agent_session' };
    mocks.getChatSession.mockResolvedValue(detail({ status: 'sleeping', wake: waking }));
    const view = renderHook(() => useSessionLifecycle('proj-1', 'sess-1', false), { wrapper });
    await waitFor(() => expect(view.result.current.isWaking).toBe(true));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.open());
    await waitFor(() => expect(mocks.getChatSession).toHaveBeenCalledTimes(2));
    return { ...view, socket, waking };
  }

  it('stays with a wake whose chat is marked failed on the way to a fresh agent', async () => {
    const { result, socket, waking } = await renderWaking();
    const failedRead = deferred<ReturnType<typeof detail>>();
    mocks.getChatSession.mockReturnValueOnce(failedRead.promise);

    act(() => socket.deliver({ type: 'session.failed', payload: { sessionId: 'sess-1' } }));
    await waitFor(() => expect(mocks.getChatSession).toHaveBeenCalledTimes(3));
    expect(result.current.sessionState).toBe('sleeping');

    await act(async () => {
      failedRead.resolve(detail({ status: 'failed', wake: waking }));
      await failedRead.promise;
    });
    await waitFor(() => expect(result.current.session?.status).toBe('failed'));
    expect(result.current.sessionState).toBe('sleeping');
    expect(result.current.isWaking).toBe(true);
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);

    mocks.getChatSession.mockResolvedValue(detail({ status: 'active' }));
    act(() => socket.deliver(sessionUpdated({ status: 'active', workspaceId: 'ws-2' })));
    await waitFor(() => expect(result.current.sessionState).toBe('active'));
  });

  it('shows a chat as ended when its wake really failed', async () => {
    const { result, socket } = await renderWaking();
    mocks.getChatSession.mockResolvedValue(detail({ status: 'failed' }));

    act(() => socket.deliver({ type: 'session.failed', payload: { sessionId: 'sess-1' } }));

    await waitFor(() => expect(result.current.sessionState).toBe('terminated'));
    expect(result.current.isWaking).toBe(false);
  });

  it('a reconcile read overtaken by a later push keeps its rows but not its session', async () => {
    const { result, socket } = await renderConnected();
    const reconcileRead = deferred<ReturnType<typeof detail>>();
    mocks.getChatSession.mockReturnValueOnce(reconcileRead.promise);

    // A same-status push (a re-wake) starts a read; a rename arrives while it is in flight.
    act(() => socket.deliver(sessionUpdated({ status: 'active' })));
    await waitFor(() => expect(mocks.getChatSession).toHaveBeenCalledTimes(2));
    act(() => socket.deliver(sessionUpdated({ topic: 'Renamed' })));
    await waitFor(() => expect(result.current.session?.topic).toBe('Renamed'));

    const newer: ChatMessageResponse = { ...reply, id: 'm2', createdAt: 2000, sequence: 2000 };
    await act(async () => {
      reconcileRead.resolve(detail({ topic: 'Read before the rename', messages: [reply, newer] }));
      await reconcileRead.promise;
    });

    await waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2']));
    expect(result.current.session?.topic).toBe('Renamed');
  });

  it('a reconcile read overtaken by a stop does not reopen the chat', async () => {
    const { result, socket } = await renderConnected();
    const reconcileRead = deferred<ReturnType<typeof detail>>();
    mocks.getChatSession.mockReturnValueOnce(reconcileRead.promise);

    act(() => socket.deliver(sessionUpdated({ status: 'active' })));
    await waitFor(() => expect(mocks.getChatSession).toHaveBeenCalledTimes(2));
    // What the server returns once the session has stopped.
    mocks.getChatSession.mockResolvedValue(detail({ status: 'stopped' }));
    act(() => socket.deliver({ type: 'session.stopped', payload: { sessionId: 'sess-1' } }));
    await waitFor(() => expect(result.current.sessionState).toBe('terminated'));

    const newer: ChatMessageResponse = { ...reply, id: 'm2', createdAt: 2000, sequence: 2000 };
    await act(async () => {
      // A real read differs from the cached session (here its topic); an identical one would be
      // kept by the query cache's structural sharing and could not show an overwrite.
      reconcileRead.resolve(
        detail({ status: 'active', topic: 'Read before the stop', messages: [reply, newer] })
      );
      await reconcileRead.promise;
    });

    // Liveness: the read was merged (its new row landed); it just did not win.
    await waitFor(() => expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2']));
    expect(result.current.session?.status).toBe('stopped');
  });

  it('says why a chat stopped while it was open, although the push does not', async () => {
    const task = { id: 'task-1', status: 'queued' } as ChatSessionResponse['task'];
    mocks.getChatSession.mockResolvedValue(detail({ task }));
    const { result, socket } = await renderConnected();
    expect(result.current.taskEmbed?.status).toBe('queued');
    const errorMessage = "The machine in this project's compute pool did not answer.";
    const failed = { ...task, status: 'failed', errorMessage } as ChatSessionResponse['task'];
    const stopRead = deferred<ReturnType<typeof detail>>();
    mocks.getChatSession.mockReturnValue(stopRead.promise);

    act(() => socket.deliver({ type: 'session.stopped', payload: { sessionId: 'sess-1' } }));

    // The stop shows at once, before the read that explains it.
    await waitFor(() => expect(result.current.sessionState).toBe('terminated'));
    expect(result.current.taskEmbed?.errorMessage).toBeUndefined();
    await act(async () => {
      stopRead.resolve(detail({ status: 'stopped', task: failed }));
      await stopRead.promise;
    });
    await waitFor(() => expect(result.current.taskEmbed?.errorMessage).toBe(errorMessage));
    expect(result.current.sessionState).toBe('terminated');
  });

  it('ignores a status the DO does not push on session.updated', async () => {
    const { result, socket } = await renderConnected();

    act(() => socket.deliver(sessionUpdated({ status: 'stopped', topic: 'Renamed' })));

    // The valid field in the same push still lands, so the push was processed.
    await waitFor(() => expect(result.current.session?.topic).toBe('Renamed'));
    expect(result.current.sessionState).toBe('active');
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);
  });

  it('ignores a sleep pushed for another session', async () => {
    const { result, socket } = await renderConnected();

    act(() =>
      socket.deliver({
        type: 'session.updated',
        payload: { sessionId: 'sess-2', status: 'sleeping' },
      })
    );
    act(() => socket.deliver(sessionUpdated({ topic: 'Still mine' })));

    await waitFor(() => expect(result.current.session?.topic).toBe('Still mine'));
    expect(result.current.sessionState).toBe('active');
  });
});
