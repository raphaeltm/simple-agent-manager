/**
 * The app's notification socket (slice C): it refreshes instead of polling. An `inbox.changed`
 * frame refreshes the inbox lists, counts and open item; a notification frame refreshes only the
 * notification lists; a burst is coalesced into one refresh; any reopen after a gap catches up;
 * malformed frames are dropped. The socket stays alive: a missing pong drops and reconnects it, a
 * hidden tab parks reconnects until it is visible, and a visible tab never gives up.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getNotificationWsUrl: () => 'ws://localhost:9/ws',
}));
vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'user-1' }));

const { useNotificationSocket, NOTIFICATION_REFRESH_DEBOUNCE_MS } =
  await import('../../../src/hooks/useNotificationSocket');
const { PING_INTERVAL_MS, PONG_TIMEOUT_MS, MAX_RECONNECT_DELAY } =
  await import('../../../src/hooks/chat-websocket-config');
const { NOTIFICATION_WS_PING } = await import('@simple-agent-manager/shared');

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static sockets: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    FakeWebSocket.sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** The server or network closed it. */
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  send(data: string) {
    this.sent.push(data);
  }
}

let hidden = false;

function notification(type: string) {
  return {
    id: `n-${type}`,
    projectId: 'p1',
    taskId: null,
    sessionId: 's1',
    type,
    urgency: 'high',
    title: 'T',
    body: null,
    actionUrl: null,
    metadata: null,
    readAt: null,
    dismissedAt: null,
    createdAt: new Date().toISOString(),
  };
}

let client: QueryClient;
let invalidated: unknown[][];

function setup(cached = false) {
  client = new QueryClient();
  invalidated = [];
  const original = client.invalidateQueries.bind(client);
  vi.spyOn(client, 'invalidateQueries').mockImplementation((filters, options) => {
    invalidated.push([...(filters?.queryKey ?? [])]);
    return original(filters, options);
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  renderHook(() => useNotificationSocket(), { wrapper });
  const socket = FakeWebSocket.sockets.at(-1)!;
  if (cached) client.setQueryData([...COMMANDS, 'p', 'chat'], {});
  act(() => socket.open());
  return socket;
}

async function frame(socket: FakeWebSocket, payload: unknown) {
  await act(async () => {
    socket.onmessage?.({ data: JSON.stringify(payload) });
  });
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(NOTIFICATION_REFRESH_DEBOUNCE_MS + 10);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.sockets = [];
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const INBOX_LISTS = ['auth', 'user-1', 'inbox', 'list'];
const INBOX_COUNTS = ['auth', 'user-1', 'inbox', 'count'];
// The open item, so an agent's response shows in its conversation.
const INBOX_ITEMS = ['auth', 'user-1', 'inbox', 'item'];
const NOTIFICATIONS = ['auth', 'user-1', 'notifications'];
const COMMANDS = ['auth', 'user-1', 'approved-commands'];

const INBOX = [INBOX_LISTS, INBOX_COUNTS, INBOX_ITEMS, COMMANDS];

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useNotificationSocket', () => {
  it('catches a proposal missed between the chat read and initial connection', () => {
    setup(true);
    expect(invalidated).toEqual([COMMANDS]);
  });

  it('a burst of inbox.changed frames refreshes the inbox lists, counts and open item once', async () => {
    const socket = setup();
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    await frame(socket, { type: 'inbox.changed', projectId: null });
    expect(invalidated).toEqual([]);
    await settle();
    expect(invalidated).toEqual(INBOX);
  });

  it('a notification frame refreshes only the notification lists, even for an ask type', async () => {
    // The inbox refresh comes from the server's inbox.changed frame, which it sends for every
    // notification that touches an inbox, including update types (a system error, a task).
    const socket = setup();
    await frame(socket, { type: 'notification.new', notification: notification('needs_input') });
    await frame(socket, { type: 'notification.new', notification: notification('task_complete') });
    await frame(socket, { type: 'notification.read', notificationId: 'n-1' });
    await settle();
    expect(invalidated).toEqual([NOTIFICATIONS]);
  });

  it('reconnects after a close and catches up on everything once', async () => {
    const socket = setup();
    await settle();
    expect(invalidated).toEqual([]);
    act(() => socket.drop());
    await advance(1_000);
    const next = FakeWebSocket.sockets.at(-1)!;
    expect(next).not.toBe(socket);
    act(() => next.open());
    await settle();
    expect(invalidated).toEqual([NOTIFICATIONS, ...INBOX]);
  });

  it('catches up when the first handshake failed', async () => {
    client = new QueryClient();
    invalidated = [];
    const original = client.invalidateQueries.bind(client);
    vi.spyOn(client, 'invalidateQueries').mockImplementation((filters, options) => {
      invalidated.push([...(filters?.queryKey ?? [])]);
      return original(filters, options);
    });
    renderHook(() => useNotificationSocket(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    await advance(1_000);
    act(() => FakeWebSocket.sockets.at(-1)!.open());
    await settle();
    expect(invalidated).toEqual([NOTIFICATIONS, ...INBOX]);
  });

  it('pings with the auto-response frame and reconnects when no pong comes back', async () => {
    const socket = setup();
    await advance(PING_INTERVAL_MS);
    expect(socket.sent).toEqual([NOTIFICATION_WS_PING]);
    await advance(PONG_TIMEOUT_MS);
    expect(socket.closed).toBe(true);
    await advance(1_000);
    expect(FakeWebSocket.sockets).toHaveLength(2);
  });

  it('keeps a socket that answers its ping', async () => {
    const socket = setup();
    await advance(PING_INTERVAL_MS);
    await frame(socket, { type: 'pong' });
    await advance(PONG_TIMEOUT_MS + 1_000);
    expect(socket.closed).toBe(false);
    expect(FakeWebSocket.sockets).toHaveLength(1);
    await settle();
    expect(invalidated).toEqual([]);
  });

  it('parks reconnects while hidden and reconnects at once when visible', async () => {
    const socket = setup();
    hidden = true;
    act(() => socket.drop());
    await advance(MAX_RECONNECT_DELAY * 3);
    expect(FakeWebSocket.sockets).toHaveLength(1);
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(FakeWebSocket.sockets).toHaveLength(2);
    act(() => FakeWebSocket.sockets.at(-1)!.open());
    await settle();
    expect(invalidated).toEqual([NOTIFICATIONS, ...INBOX]);
  });

  it('becoming visible pings an open socket instead of replacing it', async () => {
    const socket = setup();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(socket.sent).toEqual([NOTIFICATION_WS_PING]);
    expect(FakeWebSocket.sockets).toHaveLength(1);
  });

  it('coming back online reconnects a dead socket without waiting for the backoff', async () => {
    const socket = setup();
    for (let i = 0; i < 4; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      await advance(MAX_RECONNECT_DELAY);
    }
    const before = FakeWebSocket.sockets.length;
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    act(() => window.dispatchEvent(new Event('online')));
    expect(FakeWebSocket.sockets.length).toBe(before + 1);
    expect(socket).toBe(FakeWebSocket.sockets[0]);
  });

  it('keeps retrying while visible, past the old ten-attempt cap', async () => {
    setup();
    for (let i = 0; i < 15; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      await advance(MAX_RECONNECT_DELAY);
    }
    expect(FakeWebSocket.sockets).toHaveLength(16);
  });

  it('ignores frames from a socket it has replaced', async () => {
    const socket = setup();
    await advance(PING_INTERVAL_MS + PONG_TIMEOUT_MS);
    await settle();
    invalidated = [];
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    act(() => socket.onclose?.());
    await settle();
    expect(invalidated).toEqual([]);
  });

  it('drops malformed frames and logs them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const socket = setup();
    await frame(socket, { type: 'notification.new' });
    await frame(socket, { type: 'notification.updated', notification: 42 });
    await act(async () => {
      socket.onmessage?.({ data: 'not json' });
    });
    await settle();
    expect(invalidated).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
