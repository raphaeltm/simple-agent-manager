import { DEFAULT_CHAT_SESSION_MESSAGE_LIMIT } from '@simple-agent-manager/shared';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionCatchUp } from '../../../src/components/project-message-view/useSessionCatchUp';
import { useChatWebSocket } from '../../../src/hooks/useChatWebSocket';
import { type ChatMessageResponse, getChatSession } from '../../../src/lib/api';
import { applyMessageAppend, mergeMessages } from '../../../src/lib/merge-messages';
import { useWorkspaceChatSocket } from '../../../src/pages/workspace/useWorkspaceChatSocket';

// ---------------------------------------------------------------------------
// Mock WebSocket
// ---------------------------------------------------------------------------

type WSEventHandler = ((event: unknown) => void) | null;

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  onopen: WSEventHandler = null;
  onmessage: WSEventHandler = null;
  onclose: WSEventHandler = null;
  onerror: WSEventHandler = null;
  sentMessages: string[] = [];
  closeCode?: number;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sentMessages.push(data);
  }

  close(code?: number) {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.closeCode = code;
    this.readyState = MockWebSocket.CLOSED;
    // Real browsers fire onclose after close() — needed for pong timeout
    // detection which calls close(4000) and expects onclose to trigger reconnect.
    this.onclose?.({ code: code ?? 1000 });
  }

  // Test helpers
  simulateOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  simulateMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  simulateClose(code = 1006) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

// Mock getChatSession for catch-up
vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  listChatMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
  getChatSession: vi.fn().mockResolvedValue({
    session: {
      id: 'sess-1',
      status: 'active',
      workspaceId: null,
      topic: null,
      messageCount: 0,
      startedAt: 0,
      endedAt: null,
      createdAt: 0,
    },
    messages: [
      {
        id: 'msg-catchup-1',
        sessionId: 'sess-1',
        role: 'assistant',
        content: 'caught up',
        toolMetadata: null,
        createdAt: 100,
      },
    ],
    hasMore: false,
  }),
}));

const defaultProps = {
  projectId: 'proj-1',
  sessionId: 'sess-1',
  enabled: true,
  onMessage: vi.fn(),
  onSessionStopped: vi.fn(),
  onCatchUp: vi.fn(),
};

describe('useChatWebSocket (behavioral)', () => {
  let originalWebSocket: typeof globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    originalWebSocket = globalThis.WebSocket;
    // @ts-expect-error -- mock class
    globalThis.WebSocket = MockWebSocket;
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  for (const surface of ['project', 'workspace'] as const) {
    it.each([
      'none',
      'stop',
      'output',
      'batch',
      'system',
      'access',
      'other-session',
      'invalid-activity',
    ])(`${surface}: fresh subscription snapshot preserves newer live %s`, async (liveEvent) => {
      const liveStop = liveEvent === 'stop';
      const template = await vi.mocked(getChatSession)('proj-1', 'sess-1');
      let release!: (value: typeof template) => void;
      const pending = new Promise<typeof template>((done) => {
        release = done;
      });
      vi.mocked(getChatSession).mockClear();
      vi.mocked(getChatSession).mockReturnValueOnce(pending);
      const plan = [{ content: 'Recovered admission plan', status: 'pending' }];
      const snapshot = {
        ...template,
        state: { activity: 'prompting', currentPlan: plan },
      } as typeof template;
      const hook = renderHook(() => {
        const [session, setSession] = useState<typeof template.session | null>(template.session);
        const [state, setState] = useState<unknown>(null);
        const [messages, setMessages] = useState<ChatMessageResponse[]>([
          { ...template.messages[0]!, sequence: 1 },
        ]);
        const onCatchUp = useSessionCatchUp(
          setSession,
          async () => {},
          (next, current = () => true) =>
            setState((previous: unknown) => ({
              ...next,
              ...(current('activity')
                ? {}
                : { activity: (previous as { activity?: string })?.activity }),
            }))
        );
        const workspaceSocket = useWorkspaceChatSocket({
          projectId: 'proj-1',
          sessionId: 'sess-1',
          sessionStatus: surface === 'workspace' ? session?.status : undefined,
          access: undefined,
          messages,
          setMessages,
          setSession,
        });
        useChatWebSocket({
          ...defaultProps,
          enabled: surface === 'project',
          onMessage: () =>
            setState((previous: unknown) => ({
              ...(previous as object),
              activity: 'responding',
            })),
          onCatchUp,
          onSessionStopped: () => {
            setSession((previous) => previous && { ...previous, status: 'stopped' });
            setState({ activity: 'idle' });
          },
        });
        return {
          session,
          plan: (state as { currentPlan?: unknown } | null)?.currentPlan,
          activity:
            surface === 'workspace'
              ? workspaceSocket.agentActivity
              : (state as { activity?: string } | null)?.activity,
        };
      });
      await act(async () => {
        MockWebSocket.instances[0]!.simulateOpen();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getChatSession).toHaveBeenCalledTimes(1);
      if (liveStop)
        act(() =>
          MockWebSocket.instances[0]!.simulateMessage({
            type: 'session.stopped',
            payload: { sessionId: 'sess-1' },
          })
        );
      const socket = MockWebSocket.instances[0]!;
      const output = {
        sessionId: 'sess-1',
        id: 'live-output',
        role: 'assistant',
        content: 'fresh output',
        sequence: 2,
      };
      if (liveEvent === 'output')
        act(() => socket.simulateMessage({ type: 'message.new', payload: output }));
      if (liveEvent === 'batch')
        act(() =>
          socket.simulateMessage({
            type: 'messages.batch',
            payload: { sessionId: 'sess-1', messages: [output] },
          })
        );
      // Project chat counts a `system` row as activity; the workspace view does not, so its
      // snapshot activity must survive one.
      if (liveEvent === 'system')
        act(() =>
          socket.simulateMessage({
            type: 'message.new',
            payload: { ...output, id: 'live-system', role: 'system', content: 'build log' },
          })
        );
      if (liveEvent === 'access')
        act(() =>
          socket.simulateMessage({
            type: 'session.access.changed',
            payload: { sessionId: 'sess-1' },
          })
        );
      if (liveEvent === 'other-session')
        act(() =>
          socket.simulateMessage({ type: 'session.stopped', payload: { sessionId: 'other' } })
        );
      if (liveEvent === 'invalid-activity')
        act(() =>
          socket.simulateMessage({
            type: 'session.activity',
            payload: { sessionId: 'sess-1', activity: 'invalid' },
          })
        );
      if (liveEvent === 'output' || liveEvent === 'batch')
        expect(hook.result.current.activity).toBe('responding');
      await act(async () => {
        release(snapshot);
        await pending;
      });
      expect(hook.result.current.session?.status).toBe(liveStop ? 'stopped' : 'active');
      const liveActivity =
        ['output', 'batch'].includes(liveEvent) ||
        (liveEvent === 'system' && surface === 'project');
      expect(hook.result.current.activity).toBe(
        liveStop ? 'idle' : liveActivity ? 'responding' : 'prompting'
      );
      if (surface === 'project') expect(hook.result.current.plan).toEqual(plan);
      hook.unmount();
    });
  }

  it('workspace: a held first-open tool reset preserves output arriving during its fetch', async () => {
    const template = await vi.mocked(getChatSession)('proj-1', 'sess-1');
    let release!: (value: typeof template) => void;
    const held = new Promise<typeof template>((done) => {
      release = done;
    });
    vi.mocked(getChatSession).mockClear();
    vi.mocked(getChatSession)
      .mockResolvedValueOnce({
        ...template,
        toolChanges: { revision: 9, resetRequired: true, messages: [] },
      })
      .mockReturnValueOnce(held);
    const hook = renderHook(() => {
      const [messages, setMessages] = useState<ChatMessageResponse[]>([
        { ...template.messages[0]!, sequence: 1 },
      ]);
      const [, setSession] = useState<typeof template.session | null>(template.session);
      useWorkspaceChatSocket({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        sessionStatus: 'active',
        access: undefined,
        messages,
        setMessages,
        setSession,
      });
      return messages;
    });
    await act(async () => {
      MockWebSocket.instances[0]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getChatSession).toHaveBeenCalledTimes(2);
    act(() =>
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        payload: {
          sessionId: 'sess-1',
          messageId: 'during-reset',
          role: 'assistant',
          content: 'live during reset',
          sequence: 2,
        },
      })
    );
    expect(hook.result.current.some((message) => message.id === 'during-reset')).toBe(true);
    await act(async () => {
      release(template);
      await held;
    });
    expect(hook.result.current.some((message) => message.id === 'during-reset')).toBe(true);
    hook.unmount();
  });

  it('creates a WebSocket connection when enabled', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0]!.url).toContain('/api/projects/proj-1/sessions/ws');
    // Session-scoped server-side filtering: sessionId must be in WS URL query params
    expect(MockWebSocket.instances[0]!.url).toContain('sessionId=');
    expect(MockWebSocket.instances[0]!.url).toContain('toolReplace=tool-replace-v1');
  });

  it('advertises append support only when it can apply canonical deltas', () => {
    const onMessageAppend = vi.fn().mockReturnValue(true);
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessageAppend }));
    const socket = MockWebSocket.instances[0]!;
    expect(socket.url).toContain('messageAppend=message-append-v1');
    act(() => socket.simulateOpen());
    const payload = { id: 'canonical', sessionId: 'sess-1', content: '🙂', offset: 5, revision: 7 };
    act(() => socket.simulateMessage({ type: 'message.append', payload }));
    expect(onMessageAppend).toHaveBeenCalledExactlyOnceWith(payload);
    expect(defaultProps.onMessage).not.toHaveBeenCalled();
    act(() =>
      socket.simulateMessage({
        type: 'message.append',
        payload: { ...payload, sessionId: 'other' },
      })
    );
    expect(onMessageAppend).toHaveBeenCalledTimes(1);
  });

  it('recovers a missing canonical base behind a full newer page without reconnecting forever', async () => {
    const template = await getChatSession('proj-1', 'sess-1');
    vi.mocked(getChatSession).mockClear();
    const base: ChatMessageResponse = {
      id: 'missing-base',
      sessionId: 'sess-1',
      role: 'assistant',
      content: 'prefix',
      createdAt: 10,
      sequence: 10,
      toolMetadata: null,
    };
    const tools: ChatMessageResponse[] = Array.from({ length: 501 }, (_, index) => ({
      ...base,
      id: `tool-${index}`,
      role: 'tool',
      content: `tool ${index}`,
      createdAt: index + 100,
      sequence: index + 100,
    }));
    let resolveSnapshot: (value: typeof template) => void = () => {};
    vi.mocked(getChatSession)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        })
      )
      .mockResolvedValueOnce({ ...template, messages: [base], hasMore: false });
    let cached: ChatMessageResponse[] = [];
    const onMessageAppend = vi.fn((append) => {
      const applied = applyMessageAppend(cached, append);
      cached = applied.messages;
      return !applied.needsCatchUp;
    });
    const onCatchUp = vi.fn((messages: ChatMessageResponse[]) => {
      cached = mergeMessages(cached, messages, 'append');
    });
    renderHook(() =>
      useChatWebSocket({
        ...defaultProps,
        onMessageAppend,
        onCatchUp,
        onMessage: (message) => {
          cached = mergeMessages(cached, [message], 'append');
        },
      })
    );
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.simulateOpen());
    act(() =>
      socket.simulateMessage({
        type: 'message.append',
        payload: {
          id: base.id,
          sessionId: 'sess-1',
          content: ' tail',
          offset: 6,
          revision: 11,
        },
      })
    );
    act(() =>
      socket.simulateMessage({
        type: 'messages.batch',
        payload: { sessionId: 'sess-1', messages: tools },
      })
    );
    await act(async () => {
      resolveSnapshot({ ...template, messages: tools, hasMore: true });
    });
    expect(vi.mocked(getChatSession)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(getChatSession)).toHaveBeenLastCalledWith('proj-1', 'sess-1', {
      before: '[100,100,"tool-0"]',
      limit: 500,
    });
    expect(cached).toHaveLength(502);
    expect(cached[0]?.content).toBe('prefix tail');
    expect(socket.closeCode).toBeUndefined();
  });

  it('ignores an old socket opening after a session switch', () => {
    const onSubscribed = vi.fn();
    const { rerender } = renderHook(
      ({ sessionId }) => useChatWebSocket({ ...defaultProps, sessionId, onSubscribed }),
      {
        initialProps: { sessionId: 'sess-1' },
      }
    );
    const old = MockWebSocket.instances[0]!;
    rerender({ sessionId: 'sess-2' });
    act(() => old.simulateOpen());
    expect(onSubscribed).not.toHaveBeenCalled();
    expect(old.closeCode).toBe(1000);
    act(() => MockWebSocket.instances[1]!.simulateOpen());
    expect(onSubscribed).toHaveBeenCalledTimes(1);
  });

  it('ignores a deferred append recovery response after switching sessions', async () => {
    const snapshot = await getChatSession('proj-1', 'sess-1');
    let resolveSnapshot: (value: typeof snapshot) => void = () => {};
    vi.mocked(getChatSession).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSnapshot = resolve;
      })
    );
    const onMessageAppend = vi.fn().mockReturnValue(false);
    const onCatchUp = vi.fn();
    const { rerender } = renderHook(
      ({ sessionId }) =>
        useChatWebSocket({ ...defaultProps, sessionId, onMessageAppend, onCatchUp }),
      { initialProps: { sessionId: 'sess-1' } }
    );
    const old = MockWebSocket.instances[0]!;
    act(() => old.simulateOpen());
    act(() =>
      old.simulateMessage({
        type: 'message.append',
        payload: {
          id: 'old-canonical',
          sessionId: 'sess-1',
          content: ' tail',
          offset: 6,
          revision: 11,
        },
      })
    );
    rerender({ sessionId: 'sess-2' });
    const current = MockWebSocket.instances[1]!;
    await act(async () => resolveSnapshot(snapshot));

    expect(onCatchUp).not.toHaveBeenCalled();
    expect(onMessageAppend).toHaveBeenCalledTimes(1);
    expect(current.closeCode).toBeUndefined();
  });

  it('retains a missing-base delta when history fails and recovers it after reconnect', async () => {
    const template = await getChatSession('proj-1', 'sess-1');
    vi.mocked(getChatSession).mockClear();
    const base: ChatMessageResponse = {
      id: 'missing-base',
      sessionId: 'sess-1',
      role: 'assistant',
      content: 'prefix',
      createdAt: 10,
      sequence: 10,
      toolMetadata: null,
    };
    const newer = { ...base, id: 'newer-tool', role: 'tool', createdAt: 100, sequence: 100 };
    const recent = { ...template, messages: [newer], hasMore: true };
    vi.mocked(getChatSession)
      .mockResolvedValueOnce(recent)
      .mockRejectedValueOnce(new Error('temporary history failure'))
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce({ ...template, messages: [base], hasMore: false });
    let cached: ChatMessageResponse[] = [];
    const onMessageAppend = vi.fn((append) => {
      const result = applyMessageAppend(cached, append);
      cached = result.messages;
      return !result.needsCatchUp;
    });
    const onCatchUp = vi.fn((messages: ChatMessageResponse[]) => {
      cached = mergeMessages(cached, messages, 'append');
    });
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessageAppend, onCatchUp }));
    const first = MockWebSocket.instances[0]!;
    act(() => first.simulateOpen());
    await act(async () =>
      first.simulateMessage({
        type: 'message.append',
        payload: {
          id: base.id,
          sessionId: base.sessionId,
          content: ' tail',
          offset: 6,
          revision: 11,
        },
      })
    );
    expect(first.closeCode).toBe(4000);
    expect(cached.some((message) => message.id === base.id)).toBe(false);
    act(() => vi.advanceTimersByTime(1000));
    const retry = MockWebSocket.instances[1]!;
    await act(async () => retry.simulateOpen());

    expect(vi.mocked(getChatSession)).toHaveBeenCalledTimes(4);
    expect(cached.find((message) => message.id === base.id)?.content).toBe('prefix tail');
    expect(retry.closeCode).toBeUndefined();
  });

  it('retains bounded recovery targets when pending appends overflow a stalled request', async () => {
    const template = await getChatSession('proj-1', 'sess-1');
    vi.mocked(getChatSession).mockClear();
    const base: ChatMessageResponse = {
      id: 'overflow-base',
      sessionId: 'sess-1',
      role: 'assistant',
      content: 'prefix',
      createdAt: 10,
      sequence: 10,
      toolMetadata: null,
    };
    const newer = { ...base, id: 'newer-tool', role: 'tool', createdAt: 100, sequence: 100 };
    const recent = { ...template, messages: [newer], hasMore: true };
    let releaseStalled: (value: typeof template) => void = () => {};
    vi.mocked(getChatSession)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          releaseStalled = resolve;
        })
      )
      .mockResolvedValueOnce(recent)
      .mockResolvedValueOnce({ ...template, messages: [base], hasMore: false });
    let cached: ChatMessageResponse[] = [];
    const onMessageAppend = vi.fn((append) => {
      const result = applyMessageAppend(cached, append);
      cached = result.messages;
      return !result.needsCatchUp;
    });
    const onCatchUp = vi.fn((messages: ChatMessageResponse[]) => {
      cached = mergeMessages(cached, messages, 'append');
    });
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessageAppend, onCatchUp }));
    const first = MockWebSocket.instances[0]!;
    act(() => first.simulateOpen());
    const queued = DEFAULT_CHAT_SESSION_MESSAGE_LIMIT + 1;
    const frame = (index: number) => ({
      type: 'message.append',
      payload: {
        id: base.id,
        sessionId: base.sessionId,
        content: 'x',
        offset: base.content.length + index,
        revision: base.content.length + index + 1,
      },
    });
    act(() => {
      for (let index = 0; index < queued; index++) first.simulateMessage(frame(index));
      first.simulateMessage(frame(queued));
    });
    expect(first.closeCode).toBe(4000);
    expect(onMessageAppend).toHaveBeenCalledTimes(queued);
    act(() => vi.advanceTimersByTime(1000));
    const retry = MockWebSocket.instances[1]!;
    await act(async () => retry.simulateOpen());

    expect(vi.mocked(getChatSession)).toHaveBeenCalledTimes(3);
    expect(cached.find((message) => message.id === base.id)?.content).toBe(
      base.content + 'x'.repeat(queued)
    );
    expect(retry.closeCode).toBeUndefined();
    const applied = onMessageAppend.mock.calls.length;
    await act(async () => releaseStalled(recent));
    expect(onMessageAppend).toHaveBeenCalledTimes(applied);
  });

  it('refreshes a missing append base even when no later chunk arrives', async () => {
    const onMessageAppend = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const onCatchUp = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessageAppend, onCatchUp }));
    const socket = MockWebSocket.instances[0]!;
    act(() => socket.simulateOpen());
    const payload = {
      id: 'canonical',
      sessionId: 'sess-1',
      content: 'tail',
      offset: 10,
      revision: 14,
    };
    await act(async () => socket.simulateMessage({ type: 'message.append', payload }));
    expect(onCatchUp).toHaveBeenCalledTimes(1);
    expect(onMessageAppend).toHaveBeenCalledTimes(2);
  });

  it('does not create WebSocket when disabled', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps, enabled: false }));

    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('transitions to connected state on open', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    expect(result.current.connectionState).toBe('connecting');

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    expect(result.current.connectionState).toBe('connected');
  });

  it('calls onMessage when a message.new event arrives', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        sessionId: 'sess-1',
        id: 'msg-1',
        role: 'assistant',
        content: 'Hello',
        createdAt: Date.now(),
      });
    });

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'msg-1',
        role: 'assistant',
        content: 'Hello',
      })
    );
  });

  it('keeps the server-written SAM notice on a live message.new', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));
    const samNotice = { v: 1, type: 'agent.message', headline: 'Message from another agent' };

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        sessionId: 'sess-1',
        messageId: 'msg-2',
        role: 'user',
        content: 'SAM notice (system-generated, not a human message): …',
        toolMetadata: { kind: 'durable_prompt_delivery', source: 'project_event_wake', samNotice },
        createdAt: 200,
      });
    });

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'msg-2',
        role: 'user',
        toolMetadata: expect.objectContaining({ samNotice }),
      })
    );
  });

  it('ignores messages for different sessions', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        sessionId: 'sess-other',
        id: 'msg-1',
        role: 'assistant',
        content: 'Wrong session',
      });
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  it('calls onSessionStopped on session.stopped event', () => {
    const onSessionStopped = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionStopped }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.stopped',
        sessionId: 'sess-1',
      });
    });

    expect(onSessionStopped).toHaveBeenCalledOnce();
  });

  it('asks the viewer to re-check access when this session is shared or unshared', () => {
    const onSessionAccessChanged = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionAccessChanged }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.access.changed',
        payload: { sessionId: 'other-session', reason: 'revoked' },
      });
    });
    expect(onSessionAccessChanged).not.toHaveBeenCalled();

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.access.changed',
        payload: { sessionId: defaultProps.sessionId, reason: 'revoked' },
      });
    });
    expect(onSessionAccessChanged).toHaveBeenCalledTimes(1);
  });

  it('forwards all supported session.activity states', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      for (const activity of ['prompting', 'recovering', 'error', 'idle']) {
        MockWebSocket.instances[0]!.simulateMessage({
          type: 'session.activity',
          sessionId: 'sess-1',
          activity,
          promptStartedAt: 123,
        });
      }
    });

    expect(onAgentActivity).toHaveBeenCalledTimes(4);
    expect(onAgentActivity).toHaveBeenNthCalledWith(1, 'prompting', 123, undefined, null);
    expect(onAgentActivity).toHaveBeenNthCalledWith(2, 'recovering', 123, undefined, null);
    expect(onAgentActivity).toHaveBeenNthCalledWith(3, 'error', 123, undefined, null);
    expect(onAgentActivity).toHaveBeenNthCalledWith(4, 'idle', 123, undefined, null);
  });

  it('forwards the agent restart marker only when the restart report carried one', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        sessionId: 'sess-1',
        activity: 'recovering',
        promptStartedAt: null,
        agentRestartStartedAt: 456,
      });
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        sessionId: 'sess-1',
        activity: 'recovering',
        promptStartedAt: null,
        agentRestartStartedAt: null,
      });
    });

    expect(onAgentActivity).toHaveBeenNthCalledWith(1, 'recovering', null, undefined, 456);
    expect(onAgentActivity).toHaveBeenNthCalledWith(2, 'recovering', null, undefined, null);
  });

  it('forwards steering support from session.activity only when the server sent it', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      for (const steeringSupported of [false, true, null, undefined]) {
        MockWebSocket.instances[0]!.simulateMessage({
          type: 'session.activity',
          sessionId: 'sess-1',
          activity: 'prompting',
          promptStartedAt: 123,
          steeringSupported,
        });
      }
    });

    expect(onAgentActivity.mock.calls.map((call) => call[2])).toEqual([
      false,
      true,
      undefined,
      undefined,
    ]);
  });

  it('forwards a session.wake_progress event with its parsed phase', () => {
    // This branch parses untrusted WS JSON and is what makes the wake banner
    // update ahead of the fallback poll. Tested here, at the real onmessage
    // handler, rather than by calling the reducer directly.
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        sessionId: 'sess-1',
        recoveryStatus: 'waking',
        wakePhase: 'node_provisioning',
      });
    });

    expect(onWakeProgress).toHaveBeenCalledTimes(1);
    expect(onWakeProgress).toHaveBeenCalledWith({
      recoveryStatus: 'waking',
      wakePhase: 'node_provisioning',
      // A server that predates attempt ids sends none; the hook keeps its old latch.
      wakeAttemptId: null,
    });
  });

  it('forwards the terminal wake states so the banner can clear', () => {
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      for (const recoveryStatus of ['restored', 'failed']) {
        MockWebSocket.instances[0]!.simulateMessage({
          type: 'session.wake_progress',
          sessionId: 'sess-1',
          recoveryStatus,
          wakePhase: null,
        });
      }
    });

    expect(onWakeProgress).toHaveBeenCalledTimes(2);
    expect(onWakeProgress).toHaveBeenNthCalledWith(1, {
      recoveryStatus: 'restored',
      wakePhase: null,
      wakeAttemptId: null,
    });
    expect(onWakeProgress).toHaveBeenNthCalledWith(2, {
      recoveryStatus: 'failed',
      wakePhase: null,
      wakeAttemptId: null,
    });
  });

  it('normalizes an unknown wake phase to null instead of trusting it', () => {
    // The phase is rendered as a label; an unrecognized value must degrade to the
    // generic pending copy, never leak through as text.
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        sessionId: 'sess-1',
        recoveryStatus: 'waking',
        wakePhase: 'not_a_real_step',
      });
    });

    expect(onWakeProgress).toHaveBeenCalledWith({
      recoveryStatus: 'waking',
      wakePhase: null,
      wakeAttemptId: null,
    });
  });

  it('forwards the wake attempt a push names, and drops a non-string one', () => {
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        payload: {
          sessionId: 'sess-1',
          recoveryStatus: 'restored',
          wakePhase: null,
          wakeAttemptId: '01WAKEATTEMPT',
        },
      });
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        payload: { sessionId: 'sess-1', recoveryStatus: 'waking', wakeAttemptId: 42 },
      });
    });

    expect(onWakeProgress).toHaveBeenNthCalledWith(1, {
      recoveryStatus: 'restored',
      wakePhase: null,
      wakeAttemptId: '01WAKEATTEMPT',
    });
    expect(onWakeProgress).toHaveBeenNthCalledWith(2, {
      recoveryStatus: 'waking',
      wakePhase: null,
      wakeAttemptId: null,
    });
  });

  it('ignores a session.wake_progress with an unknown recovery status', () => {
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        sessionId: 'sess-1',
        recoveryStatus: 'bogus',
        wakePhase: 'agent_session',
      });
    });

    expect(onWakeProgress).not.toHaveBeenCalled();
  });

  it('ignores session.wake_progress for a different session', () => {
    // Cross-session isolation: one conversation's wake must never paint a banner
    // in another.
    const onWakeProgress = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onWakeProgress }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.wake_progress',
        sessionId: 'sess-other',
        recoveryStatus: 'waking',
        wakePhase: 'agent_session',
      });
    });

    expect(onWakeProgress).not.toHaveBeenCalled();
  });

  it('calls onSessionUpdated when a session.updated event arrives', () => {
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-1',
        topic: 'Async generated title',
        workspaceId: 'ws-1',
      });
    });

    expect(onSessionUpdated).toHaveBeenCalledWith({
      topic: 'Async generated title',
      workspaceId: 'ws-1',
    });
  });

  it('forwards agentSessionId from session.updated so a page opened before the agent started learns it', () => {
    // The DO pushes this when it registers the ACP session (createAcpSession);
    // the usage-limit chip and resume/recovery key on session.agentSessionId.
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-1',
        agentSessionId: 'acp-123',
      });
    });

    expect(onSessionUpdated).toHaveBeenCalledWith({ agentSessionId: 'acp-123' });
  });

  it('forwards the lifecycle status the DO pushes on sleep and wake', () => {
    // `applySessionSleep` / `wakeSession` broadcast { sessionId, status }.
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-1',
        status: 'sleeping',
      });
    });

    expect(onSessionUpdated).toHaveBeenCalledWith({ status: 'sleeping' });
  });

  it('does not forward a status that is not a chat session status', () => {
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-1',
        status: 'hibernating',
      });
    });

    expect(onSessionUpdated).not.toHaveBeenCalled();
  });

  it('does not forward a non-string agentSessionId', () => {
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-1',
        agentSessionId: null,
      });
    });

    expect(onSessionUpdated).not.toHaveBeenCalled();
  });

  it('ignores session.updated events for different sessions', () => {
    const onSessionUpdated = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSessionUpdated }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.updated',
        sessionId: 'sess-other',
        topic: 'Wrong session',
      });
    });

    expect(onSessionUpdated).not.toHaveBeenCalled();
  });

  it('reconnects with exponential backoff on abnormal close', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    // Abnormal close — should schedule reconnect after 1000ms
    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1006);
    });

    const countAfterClose = MockWebSocket.instances.length;

    // Not yet at 999ms
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(MockWebSocket.instances.length).toBe(countAfterClose);

    // At 1000ms, reconnect fires
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockWebSocket.instances.length).toBe(countAfterClose + 1);
  });

  it('does not reconnect on normal close (code 1000)', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1000);
    });

    expect(result.current.connectionState).toBe('disconnected');
    const countAfterClose = MockWebSocket.instances.length;

    // Wait — no reconnect should happen
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(MockWebSocket.instances.length).toBe(countAfterClose);
  });

  it('gives up after MAX_RETRIES (10)', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    // Exhaust all 10 retries
    for (let i = 0; i < 10; i++) {
      const lastIdx = MockWebSocket.instances.length - 1;
      act(() => {
        MockWebSocket.instances[lastIdx]!.simulateClose(1006);
      });
      act(() => {
        vi.advanceTimersByTime(31000); // Well past max delay
      });
    }

    // 11th close — should give up
    const lastIdx = MockWebSocket.instances.length - 1;
    act(() => {
      MockWebSocket.instances[lastIdx]!.simulateClose(1006);
    });

    expect(result.current.connectionState).toBe('disconnected');

    // No more reconnects
    const countBefore = MockWebSocket.instances.length;
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(MockWebSocket.instances.length).toBe(countBefore);
  });

  it('fetches missed messages on reconnect', async () => {
    const onCatchUp = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onCatchUp }));

    // First connect — catch-up refreshes state after the initial subscription
    await act(async () => {
      MockWebSocket.instances[0]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCatchUp).toHaveBeenCalledTimes(1);

    // Disconnect
    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1006);
    });

    // Advance past backoff
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // Reconnect — should trigger catch-up to fetch missed messages
    await act(async () => {
      MockWebSocket.instances[1]!.simulateOpen();
      // Flush the getChatSession promise
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onCatchUp).toHaveBeenCalledTimes(2);
    expect(onCatchUp).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'msg-catchup-1' })]),
      expect.any(Object),
      undefined,
      undefined,
      expect.any(Function)
    );
  });

  type SocketProps = { enabled: boolean };
  function renderSocket(
    callbacks: { onCatchUp: ReturnType<typeof vi.fn>; onSubscribed: ReturnType<typeof vi.fn> },
    initialProps: SocketProps
  ) {
    return renderHook(
      ({ enabled }: SocketProps) => useChatWebSocket({ ...defaultProps, enabled, ...callbacks }),
      { initialProps }
    );
  }
  async function openSocket(index: number) {
    await act(async () => {
      MockWebSocket.instances[index]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('asks the page to read what was persisted since its last load when the socket first opens', async () => {
    // The page's REST load can finish before this socket subscribes; a row persisted in between
    // (a comment sent to the agent, say) was broadcast to no socket.
    const callbacks = { onCatchUp: vi.fn(), onSubscribed: vi.fn() };
    renderSocket(callbacks, { enabled: true });
    expect(callbacks.onSubscribed).not.toHaveBeenCalled();

    await openSocket(0);

    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(1);
    // Not the newest-window catch-up: that one is for reconnects.
    expect(callbacks.onCatchUp).toHaveBeenCalledTimes(1);
  });

  it('asks before delivering any frame of the new socket, so a newer row cannot skip the gap', async () => {
    const order: string[] = [];
    const callbacks = {
      onCatchUp: vi.fn(),
      onSubscribed: vi.fn(() => {
        order.push('subscribed');
      }),
    };
    renderHook(() =>
      useChatWebSocket({
        ...defaultProps,
        ...callbacks,
        onMessage: (msg) => order.push(`message:${msg.id}`),
      })
    );

    await act(async () => {
      const socket = MockWebSocket.instances[0]!;
      socket.simulateOpen();
      socket.simulateMessage({
        type: 'message.new',
        payload: { sessionId: 'sess-1', messageId: 'live-1', role: 'assistant', content: 'hi' },
      });
      await Promise.resolve();
    });

    expect(order).toEqual(['subscribed', 'message:live-1']);
  });

  it('asks again when a chat that slept wakes and its socket opens', async () => {
    const callbacks = { onCatchUp: vi.fn(), onSubscribed: vi.fn() };
    const { rerender } = renderSocket(callbacks, { enabled: true });
    await openSocket(0);
    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(1);

    // The chat sleeps (socket off) and wakes again. Rows persisted meanwhile, such as the
    // prompt that woke it, reached no socket.
    rerender({ enabled: false });
    expect(MockWebSocket.instances[0]!.readyState).toBe(MockWebSocket.CLOSED);
    rerender({ enabled: true });
    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(1);
    await openSocket(1);

    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(2);
    expect(callbacks.onCatchUp).toHaveBeenCalledTimes(2);
  });

  it('runs the newest-window catch-up on a reconnect, not the subscribe read', async () => {
    const callbacks = { onCatchUp: vi.fn(), onSubscribed: vi.fn() };
    renderSocket(callbacks, { enabled: true });
    await openSocket(0);
    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(1);

    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1006);
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    await openSocket(1);

    expect(callbacks.onCatchUp).toHaveBeenCalledTimes(2);
    expect(callbacks.onSubscribed).toHaveBeenCalledTimes(1);
  });

  it('stale onclose does not null the new active socket (BUG-2 fix)', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    const firstWs = MockWebSocket.instances[0]!;
    act(() => {
      firstWs.simulateOpen();
    });

    // Force a new connection via retry (closes old socket with 1000,
    // then creates a new one)
    act(() => {
      result.current.retry();
    });

    const secondWs = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    act(() => {
      secondWs.simulateOpen();
    });

    expect(result.current.connectionState).toBe('connected');

    // Now simulate the OLD socket's onclose firing late (stale event)
    act(() => {
      firstWs.onclose?.({ code: 1006 });
    });

    // Should NOT affect the state — guard prevents it
    expect(result.current.connectionState).toBe('connected');
    expect(result.current.wsRef.current).toBe(secondWs);
  });

  it('cleans up socket on unmount', () => {
    const { unmount } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    const ws = MockWebSocket.instances[0]!;
    unmount();

    expect(ws.closeCode).toBe(1000);
  });

  it('retry resets state and reconnects', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateClose(1006);
    });

    // Retry
    act(() => {
      result.current.retry();
    });

    const newWs = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    act(() => {
      newWs.simulateOpen();
    });

    expect(result.current.connectionState).toBe('connected');
  });

  it('retry triggers message catch-up (CodeRabbit fix)', async () => {
    const onCatchUp = vi.fn();
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps, onCatchUp }));

    // First connect — catch-up refreshes state after the initial subscription
    await act(async () => {
      MockWebSocket.instances[0]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCatchUp).toHaveBeenCalledTimes(1);

    // Disconnect
    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1006);
    });

    // Retry (manual) — should trigger catch-up to fetch missed messages
    act(() => {
      result.current.retry();
    });

    await act(async () => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onCatchUp).toHaveBeenCalledTimes(2);
  });

  it('sends ping every 30 seconds when connected', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    const ws = MockWebSocket.instances[0]!;
    expect(ws.sentMessages).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(ws.sentMessages).toHaveLength(1);
    expect(JSON.parse(ws.sentMessages[0]!)).toEqual({ type: 'ping' });
  });

  it('does not send ping when socket is not open', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    // Socket is CONNECTING (readyState = 0), not OPEN
    const ws = MockWebSocket.instances[0]!;
    expect(ws.readyState).toBe(MockWebSocket.CONNECTING);

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(ws.sentMessages).toHaveLength(0);
  });

  // ===========================================================================
  // Pong timeout detection — force-closes stale connections that stop
  // responding to pings. Without this, Cloudflare/proxy-dropped connections
  // appear open but silently drop all messages.
  // ===========================================================================

  it('force-closes the WebSocket if no pong arrives within 10s of a ping', () => {
    const { result } = renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    const ws = MockWebSocket.instances[0]!;

    // Trigger first ping
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(ws.sentMessages).toHaveLength(1);
    expect(ws.readyState).toBe(MockWebSocket.OPEN);

    // Advance 10s without pong — timeout should fire and close
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    // Must trigger reconnect, not just disconnect
    expect(result.current.connectionState).toBe('reconnecting');
  });

  it('clears the pong timeout when a pong message is received', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    const ws = MockWebSocket.instances[0]!;

    // Trigger first ping
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(ws.sentMessages).toHaveLength(1);

    // Receive pong before timeout
    act(() => {
      ws.simulateMessage({ type: 'pong' });
    });

    // Advance well past the timeout window — socket should still be open
    act(() => {
      vi.advanceTimersByTime(15000);
    });
    expect(ws.readyState).toBe(MockWebSocket.OPEN);
  });

  it('pong messages do not trigger onMessage or other callbacks', () => {
    const onMessage = vi.fn();
    const onSessionStopped = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage, onSessionStopped }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
      MockWebSocket.instances[0]!.simulateMessage({ type: 'pong' });
    });

    expect(onMessage).not.toHaveBeenCalled();
    expect(onSessionStopped).not.toHaveBeenCalled();
  });

  it('resets the pong timeout on each new ping cycle', () => {
    renderHook(() => useChatWebSocket({ ...defaultProps }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    const ws = MockWebSocket.instances[0]!;

    // First ping at 30s, respond with pong
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    act(() => {
      ws.simulateMessage({ type: 'pong' });
    });

    // Second ping at 60s — no pong this time
    act(() => {
      vi.advanceTimersByTime(30000);
    });
    expect(ws.sentMessages).toHaveLength(2);

    // 10s after second ping without pong — should close
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(ws.readyState).toBe(MockWebSocket.CLOSED);
  });

  it('disconnects when enabled changes to false', () => {
    const { result, rerender } = renderHook((props) => useChatWebSocket(props), {
      initialProps: { ...defaultProps, enabled: true },
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });
    expect(result.current.connectionState).toBe('connected');

    rerender({ ...defaultProps, enabled: false });

    expect(result.current.connectionState).toBe('disconnected');
  });

  it('ignores malformed messages gracefully', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    // Send invalid JSON — should not throw
    act(() => {
      MockWebSocket.instances[0]!.onmessage?.({ data: 'not json{{{' });
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // messages.batch event handling (TDF message relay fix)
  // ===========================================================================

  it('delivers each message from a messages.batch event via onMessage', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'messages.batch',
        payload: {
          sessionId: 'sess-1',
          messages: [
            { id: 'batch-1', role: 'assistant', content: 'Hello', createdAt: 100 },
            { id: 'batch-2', role: 'assistant', content: 'World', createdAt: 200 },
          ],
        },
      });
    });

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'batch-1',
        content: 'Hello',
      })
    );
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'batch-2',
        content: 'World',
      })
    );
  });

  it('skips batch messages without content', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'messages.batch',
        payload: {
          sessionId: 'sess-1',
          messages: [
            { id: 'batch-1', role: 'assistant', content: 'Has content', createdAt: 100 },
            { id: 'batch-2', role: 'assistant', createdAt: 200 }, // no content
            { id: 'batch-3', role: 'assistant', content: '', createdAt: 300 }, // empty content
          ],
        },
      });
    });

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'batch-1',
        content: 'Has content',
      })
    );
  });

  it('ignores messages.batch for different sessions', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'messages.batch',
        payload: {
          sessionId: 'sess-other',
          messages: [
            { id: 'batch-1', role: 'assistant', content: 'Wrong session', createdAt: 100 },
          ],
        },
      });
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // session.agent_completed event (TDF message relay fix)
  // ===========================================================================

  it('calls onAgentCompleted on session.agent_completed event', () => {
    const onAgentCompleted = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentCompleted }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.agent_completed',
        payload: {
          sessionId: 'sess-1',
          agentCompletedAt: 1234567890,
        },
      });
    });

    expect(onAgentCompleted).toHaveBeenCalledOnce();
    expect(onAgentCompleted).toHaveBeenCalledWith(1234567890);
  });

  it('ignores session.agent_completed for different sessions', () => {
    const onAgentCompleted = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentCompleted }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.agent_completed',
        payload: {
          sessionId: 'sess-other',
          agentCompletedAt: 1234567890,
        },
      });
    });

    expect(onAgentCompleted).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // session.activity event (prompt-level status forwarding)
  // ===========================================================================

  it('calls onAgentActivity with "prompting" on session.activity event', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        payload: {
          sessionId: 'sess-1',
          activity: 'prompting',
        },
      });
    });

    expect(onAgentActivity).toHaveBeenCalledOnce();
    expect(onAgentActivity).toHaveBeenCalledWith('prompting', null, undefined, null);
  });

  it('calls onAgentActivity with "idle" on session.activity event', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        payload: {
          sessionId: 'sess-1',
          activity: 'idle',
        },
      });
    });

    expect(onAgentActivity).toHaveBeenCalledOnce();
    expect(onAgentActivity).toHaveBeenCalledWith('idle', null, undefined, null);
  });

  it('ignores session.activity for different sessions', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        payload: {
          sessionId: 'sess-other',
          activity: 'prompting',
        },
      });
    });

    expect(onAgentActivity).not.toHaveBeenCalled();
  });

  it('ignores session.activity with unknown activity value', () => {
    const onAgentActivity = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onAgentActivity }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'session.activity',
        payload: {
          sessionId: 'sess-1',
          activity: 'unknown_value',
        },
      });
    });

    expect(onAgentActivity).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // message.new with payload wrapper (broadcast format, TDF fix)
  // ===========================================================================

  it('handles message.new with payload wrapper from broadcast', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        payload: {
          sessionId: 'sess-1',
          messageId: 'msg-wrapped',
          role: 'assistant',
          content: 'Wrapped message',
          createdAt: 12345,
        },
      });
    });

    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'msg-wrapped',
        role: 'assistant',
        content: 'Wrapped message',
        createdAt: 12345,
      })
    );
  });

  it('skips message.new without content', () => {
    const onMessage = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onMessage }));

    act(() => {
      MockWebSocket.instances[0]!.simulateOpen();
    });

    act(() => {
      MockWebSocket.instances[0]!.simulateMessage({
        type: 'message.new',
        sessionId: 'sess-1',
        id: 'msg-no-content',
        role: 'assistant',
        // No content field — should be skipped
      });
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  // ===========================================================================
  // First-open state recovery must join the initial read and merge, preserving the
  // disappearing-message regression from c64ee4c7's concurrent replace strategy.
  // ===========================================================================

  it('waits for the initial read before refreshing withheld session and activity state', async () => {
    let release!: () => void;
    const initial = new Promise<void>((done) => {
      release = done;
    });
    const snapshot = await vi.mocked(getChatSession)('proj-1', 'sess-1');
    vi.mocked(getChatSession).mockClear();
    const authoritative = {
      ...snapshot,
      session: {
        ...snapshot.session,
        status: 'stopped' as const,
        topic: 'Changed while admission pending',
      },
      state: { activity: 'idle' as const, currentPlan: { title: 'New plan' } },
    };
    vi.mocked(getChatSession).mockResolvedValueOnce(authoritative as typeof snapshot);
    const onCatchUp = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onSubscribed: () => initial, onCatchUp }));
    await act(async () => {
      MockWebSocket.instances[0]!.simulateOpen();
      await Promise.resolve();
    });
    expect(onCatchUp).not.toHaveBeenCalled();
    expect(getChatSession).not.toHaveBeenCalled();
    await act(async () => {
      release();
      await initial;
    });
    expect(getChatSession).toHaveBeenCalledTimes(1);
    expect(onCatchUp).toHaveBeenCalledTimes(1);
    expect(onCatchUp).toHaveBeenCalledWith(
      authoritative.messages,
      authoritative.session,
      authoritative.state,
      undefined,
      expect.any(Function)
    );
  });

  // ===========================================================================
  // Initial subscription and reconnect now share the bounded snapshot merge.
  // The initial-read barrier above prevents c64ee4c7's replacement race.
  // See docs/notes/2026-03-23-disappearing-messages-postmortem.md
  // ===========================================================================

  it('regression: initial subscription and reconnect both merge a fresh snapshot', async () => {
    const onCatchUp = vi.fn();
    renderHook(() => useChatWebSocket({ ...defaultProps, onCatchUp }));

    // Step 1: Initial connect — simulates what happens after loadSession()
    // sets messages. Catch-up must NOT fire here.
    await act(async () => {
      MockWebSocket.instances[0]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCatchUp).toHaveBeenCalledTimes(1);

    // Step 2: Connection drops (e.g., network hiccup)
    act(() => {
      MockWebSocket.instances[0]!.simulateClose(1006);
    });

    // Step 3: Backoff timer fires, reconnect attempt
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // Step 4: Reconnect succeeds — catch-up MUST fire here to fetch missed messages
    await act(async () => {
      MockWebSocket.instances[1]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCatchUp).toHaveBeenCalledTimes(2);

    // Step 5: Another disconnect + reconnect — catch-up fires again
    act(() => {
      MockWebSocket.instances[1]!.simulateClose(1006);
    });
    act(() => {
      vi.advanceTimersByTime(2000); // 2nd backoff
    });
    await act(async () => {
      MockWebSocket.instances[2]!.simulateOpen();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCatchUp).toHaveBeenCalledTimes(3);
  });
});

vi.mock('../../../src/hooks/useCommentSubscriptionRefresh', () => ({
  useCommentSubscriptionRefresh: () => async () => {},
}));
