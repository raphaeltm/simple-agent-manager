/**
 * The app's notification socket (slice C): it refreshes instead of polling. An `inbox.changed`
 * frame refreshes the inbox lists, counts and open item; a notification frame refreshes only the
 * notification lists; a burst is coalesced into one refresh; any reopen after a gap catches up;
 * malformed frames are dropped; a hidden tab refetches nothing until it is shown; a refresh waits
 * for an inbox read in flight. The socket stays alive: a missing pong or a hung handshake drops
 * and reconnects it, a hidden tab parks reconnects until it is visible, backoff resets only once
 * the server answered, and a run of failures parks until the tab wakes.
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
const { PING_INTERVAL_MS, PONG_TIMEOUT_MS, MAX_RECONNECT_DELAY, MAX_RETRIES } =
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

/** Advance until the next reconnect attempt creates a socket, and return it. */
async function nextSocket(): Promise<FakeWebSocket> {
  const before = FakeWebSocket.sockets.length;
  for (let waited = 0; waited <= MAX_RECONNECT_DELAY; waited += 250) {
    if (FakeWebSocket.sockets.length > before) break;
    await advance(250);
  }
  expect(FakeWebSocket.sockets.length).toBe(before + 1);
  return FakeWebSocket.sockets.at(-1)!;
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

  it('a change in one project leaves another project’s inbox reads alone', async () => {
    const socket = setup();
    const keys = {
      p1List: [...INBOX_LISTS, 'p1', 'needs-you', 'default'],
      p2List: [...INBOX_LISTS, 'p2', 'needs-you', 'default'],
      allList: [...INBOX_LISTS, 'all', 'needs-you', 'default'],
      p1Count: [...INBOX_COUNTS, 'p1'],
      allCount: [...INBOX_COUNTS, 'all'],
      p1Item: [...INBOX_ITEMS, 'p1', 'ask:a'],
      p2Item: [...INBOX_ITEMS, 'p2', 'ask:b'],
      p1Commands: [...COMMANDS, 'view', 'p1', 'chat'],
    };
    for (const key of Object.values(keys)) client.setQueryData(key, {});
    const stale = () =>
      Object.entries(keys)
        .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
        .map(([name]) => name)
        .sort();
    await frame(socket, { type: 'inbox.changed', projectId: 'p2' });
    await settle();
    // Liveness: the global reads and project p2's went stale; project p1's did not.
    expect(stale()).toEqual(['allCount', 'allList', 'p2Item', 'p2List']);
    // A change without a project refreshes every inbox read.
    await frame(socket, { type: 'inbox.changed', projectId: null });
    await settle();
    expect(stale()).toEqual(Object.keys(keys).sort());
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

  it('pings with the auto-response frame as it opens and reconnects when no pong comes back', async () => {
    const socket = setup();
    expect(socket.sent).toEqual([NOTIFICATION_WS_PING]);
    await advance(PONG_TIMEOUT_MS);
    expect(socket.closed).toBe(true);
    await advance(1_000);
    expect(FakeWebSocket.sockets).toHaveLength(2);
  });

  it('keeps a socket that answers its pings', async () => {
    const socket = setup();
    await frame(socket, { type: 'pong' });
    await advance(PING_INTERVAL_MS);
    expect(socket.sent).toEqual([NOTIFICATION_WS_PING, NOTIFICATION_WS_PING]);
    await frame(socket, { type: 'pong' });
    await advance(PONG_TIMEOUT_MS + 1_000);
    expect(socket.closed).toBe(false);
    expect(FakeWebSocket.sockets).toHaveLength(1);
    await settle();
    expect(invalidated).toEqual([]);
  });

  it('drops a handshake that never finishes and tries again', async () => {
    renderHook(() => useNotificationSocket(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
      ),
    });
    const hung = FakeWebSocket.sockets.at(-1)!;
    await advance(PONG_TIMEOUT_MS - 1);
    expect(hung.closed).toBe(false);
    await advance(1);
    expect(hung.closed).toBe(true);
    await advance(1_000);
    expect(FakeWebSocket.sockets).toHaveLength(2);
  });

  it('a socket that opens and drops before answering keeps backing off', async () => {
    setup();
    for (let i = 0; i < 5; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      const next = await nextSocket();
      act(() => next.open());
    }
    const before = FakeWebSocket.sockets.length;
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    await advance(1_000);
    expect(FakeWebSocket.sockets).toHaveLength(before);
  });

  it('a socket the server answered reconnects quickly after it drops', async () => {
    setup();
    for (let i = 0; i < 5; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      const next = await nextSocket();
      act(() => next.open());
    }
    await frame(FakeWebSocket.sockets.at(-1)!, { type: 'pong' });
    const before = FakeWebSocket.sockets.length;
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    await advance(1_000);
    expect(FakeWebSocket.sockets).toHaveLength(before + 1);
  });

  it('a hidden tab refetches nothing until it is shown, then catches up once', async () => {
    const socket = setup();
    await frame(socket, { type: 'pong' });
    hidden = true;
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    await settle();
    await advance(PING_INTERVAL_MS * 2);
    expect(invalidated).toEqual([]);
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await settle();
    expect(invalidated).toEqual(INBOX);
  });

  it('waits for an inbox read already in flight instead of cancelling it', async () => {
    const socket = setup();
    let finish!: (value: unknown) => void;
    void client.fetchQuery({
      queryKey: [...INBOX_LISTS, 'all', 'needs_you', 'default'],
      queryFn: () => new Promise((resolve) => (finish = resolve)),
    });
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    await settle();
    expect(invalidated).toEqual([]);
    await act(async () => finish({ pages: [] }));
    await settle();
    expect(invalidated).toEqual(INBOX);
  });

  it('waits out a slow first read however long it takes, then refreshes', async () => {
    // A first read (no data yet) is joined, not restarted, by an invalidation: refreshing
    // while it runs could leave the list from before the change.
    const socket = setup();
    let finish!: (value: unknown) => void;
    void client.fetchQuery({
      queryKey: [...INBOX_LISTS, 'all', 'needs_you', 'default'],
      queryFn: () => new Promise((resolve) => (finish = resolve)),
    });
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    for (let i = 0; i < 10; i++) await settle();
    expect(invalidated).toEqual([]);
    await act(async () => finish({ pages: [] }));
    await settle();
    expect(invalidated).toEqual(INBOX);
  });

  it('gives up waiting for a slow refetch after the cap', async () => {
    // A refetch of data already shown would be cancelled and restarted, so it is safe to go.
    const socket = setup();
    const key = [...INBOX_LISTS, 'all', 'needs_you', 'default'];
    client.setQueryData(key, { pages: [] });
    void client.fetchQuery({ queryKey: key, queryFn: () => new Promise(() => {}), staleTime: 0 });
    await frame(socket, { type: 'inbox.changed', projectId: 'p1' });
    for (let i = 0; i < 6; i++) await settle();
    expect(invalidated).toEqual(INBOX);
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
    // The second ping: the first went as the socket opened.
    expect(socket.sent).toEqual([NOTIFICATION_WS_PING, NOTIFICATION_WS_PING]);
    expect(FakeWebSocket.sockets).toHaveLength(1);
  });

  it('coming back online reconnects a dead socket without waiting for the backoff', async () => {
    const socket = setup();
    for (let i = 0; i < 4; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      await nextSocket();
    }
    const before = FakeWebSocket.sockets.length;
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    act(() => window.dispatchEvent(new Event('online')));
    expect(FakeWebSocket.sockets.length).toBe(before + 1);
    expect(socket).toBe(FakeWebSocket.sockets[0]);
  });

  it('parks after MAX_RETRIES failed attempts in a row until the tab wakes', async () => {
    setup();
    for (let i = 0; i < MAX_RETRIES; i++) {
      act(() => FakeWebSocket.sockets.at(-1)!.drop());
      await nextSocket();
    }
    act(() => FakeWebSocket.sockets.at(-1)!.drop());
    await advance(MAX_RECONNECT_DELAY * 5);
    // The first socket plus MAX_RETRIES attempts, then nothing (a signed-out session).
    expect(FakeWebSocket.sockets).toHaveLength(MAX_RETRIES + 1);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(FakeWebSocket.sockets).toHaveLength(MAX_RETRIES + 2);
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
