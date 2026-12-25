/**
 * The Inbox page (slice C) driven through its real components, with the network mocked at the
 * edge (`fetch`), so URL building, request bodies and response handling are all exercised.
 *
 * Covers: answering each kind, archive with and without Undo (and a pending archive flushed on
 * unmount), a failed answer keeping the item, stale items closing themselves, the last item of a
 * stack landing on the next stack, the last item overall landing on the empty state, and a
 * refetch never unmounting the open item.
 */
import {
  ATTACHED_FILES_SECTION_END,
  ATTACHED_FILES_SECTION_START,
  type InboxConversation,
  type InboxItem,
  type InboxItemContext,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/hooks/useIsMobile', () => ({ useIsMobile: () => mobile.value }));
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

const { InboxPage } = await import('../../../src/pages/inbox/InboxPage');
const { INBOX_ARCHIVE_UNDO_MS } = await import('../../../src/components/inbox/useInbox');

function item(overrides: Partial<InboxItem> & { ref: string }): InboxItem {
  return {
    store: 'ask',
    kind: 'question',
    projectId: 'p1',
    projectName: 'Acme',
    sessionId: 's1',
    topic: 'Ship billing',
    taskId: 't1',
    stackKey: overrides.ref,
    title: `Title ${overrides.ref}`,
    body: 'Why the agent asks',
    blocking: true,
    agentState: 'waiting',
    status: 'open',
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    expiresAt: null,
    dueAt: null,
    answerSpec: { type: 'options', options: ['Yes', 'No'], allowText: false },
    links: [],
    canAct: true,
    untrustedContent: true,
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  keepalive: boolean;
}

interface Server {
  items: InboxItem[];
  calls: Call[];
  /** The `conversation` an item read returns, by ref (the first page; cursors continue it). */
  conversations?: Record<string, InboxConversation>;
  /** The `context` an item read returns, by ref. */
  contexts?: Record<string, InboxItemContext>;
  /** Continuation pages by `replyCursor|responseCursor`. */
  conversationPages?: Record<string, InboxConversation>;
  /** Set by `installFetch`: the agent acted on a reply to `ref`. */
  agentResponded?: (ref: string) => void;
  /** Override a response: return undefined to fall through. */
  override?: (method: string, path: string) => { status: number; body: unknown } | undefined;
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(server: Server) {
  const closed = new Set<string>();
  const archived = new Set<string>();
  // Replied items leave Needs you and are listed under Archived as with the agent, as the server
  // does (`inbox-list-core.ts`); the conversation gains the reply.
  const replied = new Set<string>();
  // The agent acted on a reply: the item returns to Needs you, changed, as the server lists it.
  server.agentResponded = (ref: string) => {
    replied.delete(ref);
    server.items = server.items.map((candidate) =>
      candidate.ref === ref
        ? {
            ...candidate,
            updatedAt: new Date(Date.now() + 60_000).toISOString(),
            latestReply: {
              userId: 'user-1',
              name: null,
              messageId: 'msg-1',
              repliedAt: new Date().toISOString(),
              deliveryState: null,
            },
          }
        : candidate
    );
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = decodeURIComponent(url.pathname);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      server.calls.push({ method, path, body, keepalive: init?.keepalive === true });
      const forced = server.override?.(method, path);
      if (forced) return json(forced.status, forced.body);
      const open = server.items.filter(
        (candidate) => !closed.has(candidate.ref) && !replied.has(candidate.ref)
      );
      if (method === 'GET' && /\/inbox\/count$/.test(path))
        return json(200, {
          needsYou: open.length,
          blocking: open.filter((i) => i.blocking).length,
        });
      if (method === 'GET' && /\/inbox$/.test(path)) {
        if (url.searchParams.get('filter') === 'archived')
          return json(200, {
            items: server.items
              .filter(
                (candidate) =>
                  archived.has(candidate.ref) || replied.has(candidate.ref) || candidate.withAgent
              )
              .map((candidate) =>
                replied.has(candidate.ref) || candidate.withAgent
                  ? { ...candidate, withAgent: true }
                  : { ...candidate, status: 'archived' }
              ),
            nextCursor: null,
            skipped: 0,
          });
        return json(200, { items: open, nextCursor: null, skipped: 0 });
      }
      const itemMatch = path.match(/\/inbox\/items\/(.+?)(\/answer|\/archive|\/reply)?$/);
      if (itemMatch) {
        const ref = itemMatch[1]!;
        const found = server.items.find((candidate) => candidate.ref === ref);
        if (!found) return json(404, { error: 'NOT_FOUND', message: 'Inbox item not found' });
        if (itemMatch[2] === '/reply') {
          replied.add(ref);
          const sent = body as { content: string; attachments?: unknown[] };
          const conversation = (server.conversations ??= {})[ref] ?? {
            replies: [],
            responses: [],
            updates: [],
            nextUpdateCursor: null,
            nextReplyCursor: null,
            nextResponseCursor: null,
            hasMore: false,
          };
          server.conversations[ref] = {
            ...conversation,
            replies: [
              ...conversation.replies,
              {
                id: `msg-${conversation.replies.length + 1}`,
                content: sent.content,
                createdAt: Date.now(),
                userId: 'user-1',
                attachments: [],
              },
            ],
          };
          return json(202, {
            ref,
            sessionId: found.sessionId,
            status: 'queued',
            messageId: 'msg-1',
            deliveryId: 'del-1',
          });
        }
        if (itemMatch[2]) {
          closed.add(ref);
          if (itemMatch[2] === '/archive') archived.add(ref);
          return json(200, {
            ref,
            outcome: itemMatch[2] === '/archive' ? 'archived' : 'answered',
            agentNotified: true,
          });
        }
        const replyCursor = url.searchParams.get('replyCursor');
        const responseCursor = url.searchParams.get('responseCursor');
        if (replyCursor || responseCursor)
          return json(200, {
            item: found,
            context: null,
            conversation:
              server.conversationPages?.[`${replyCursor ?? ''}|${responseCursor ?? ''}`] ?? null,
          });
        return json(200, {
          item: replied.has(ref) ? { ...found, withAgent: true } : found,
          context: server.contexts?.[ref] ?? {
            before: [],
            since: { messages: [], activityCount: 0, truncated: false },
          },
          conversation: server.conversations?.[ref] ?? null,
        });
      }
      if (/\/interactions\/int-1$/.test(path))
        return json(200, {
          summary: { interactionId: 'int-1', state: 'pending' },
          detail: {
            title: 'Run pnpm db:migrate',
            description: 'Adds a nullable column.',
            options: [
              { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { id: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
      if (/\/secret-requests\/sr-1$/.test(path))
        return json(200, {
          request: {
            id: 'sr-1',
            projectId: 'p1',
            envKey: 'STRIPE_KEY',
            reason: 'Needed for webhooks',
            ttlSeconds: null,
            status: 'pending',
            requestingTaskId: 't1',
            requestingChatSessionId: 's1',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            createdAt: new Date().toISOString(),
            resolvedAt: null,
            resolvedByName: null,
            secretExpiresAt: null,
          },
          existing: null,
          canResolve: true,
        });
      if (/\/secret-requests\/sr-1\/fulfill$/.test(path)) {
        closed.add('secret:sr-1');
        return json(200, {
          request: { id: 'sr-1', envKey: 'STRIPE_KEY', status: 'fulfilled' },
          agentNotified: true,
        });
      }
      if (path.startsWith('/api/notifications'))
        return json(200, { notifications: [], unreadCount: 0, nextCursor: null });
      return json(200, {});
    })
  );
}

let location = '';
function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}

type Entry = string | { pathname: string; search?: string; state?: unknown };

function renderInbox(entry: Entry | Entry[] = '/inbox') {
  const entries = Array.isArray(entry) ? entry : [entry];
  const client = new QueryClient({
    // Same focus default as the app's client (`lib/query-client.ts`): inbox queries must opt in.
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Routes>
          <Route
            path="/inbox"
            element={
              <>
                <InboxPage projectId={null} />
                <LocationProbe />
              </>
            }
          />
          <Route
            path="/projects/:id/inbox"
            element={
              <>
                <InboxPage projectId="p1" projectName="Acme" />
                <LocationProbe />
              </>
            }
          />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, client };
}

function openUrl(ref: string, project = 'p1') {
  return `/inbox?${new URLSearchParams({ item: ref, project }).toString()}`;
}

const itemPane = () => screen.getByRole('region', { name: 'Inbox item' });
const answerCalls = (server: Server) => server.calls.filter((c) => c.path.endsWith('/answer'));
const archiveCalls = (server: Server) => server.calls.filter((c) => c.path.endsWith('/archive'));

let server: Server;

beforeEach(() => {
  mobile.value = false;
  server = { items: [], calls: [] };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('InboxPage — answering', () => {
  it('answers a question, shows a receipt and moves straight to the next item', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Sent “Yes”');
    expect(answerCalls(server)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/api/projects/p1/inbox/items/ask:a/answer',
        body: { answer: 'Yes' },
      }),
    ]);
    await waitFor(() => expect(location).toContain('item=ask%3Ab'));
  });

  it('answers a permission with the option the agent supplied', async () => {
    server.items = [
      item({
        ref: 'attention:s1:m1',
        store: 'attention',
        kind: 'permission',
        answerSpec: { type: 'interaction', interactionId: 'int-1', interactionKind: 'permission' },
      }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow once' }));
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]).toMatchObject({
      path: '/api/projects/p1/inbox/items/attention:s1:m1/answer',
      body: { optionId: 'allow-once' },
    });
    // The command stays in the body; only the buttons were pinned.
    expect(server.calls.some((c) => /\/sessions\/s1\/interactions\/int-1$/.test(c.path))).toBe(
      true
    );
  });

  it('supplies a secret through the secret form', async () => {
    server.items = [
      item({
        ref: 'secret:sr-1',
        store: 'secret',
        kind: 'secret',
        answerSpec: { type: 'secret', envKey: 'STRIPE_KEY', requestId: 'sr-1' },
      }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.change(await screen.findByPlaceholderText('Paste the secret value'), {
      target: { value: 'sk_live_x' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save secret' }));
    await screen.findByText('Nothing needs you');
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Saved STRIPE_KEY');
    const fulfil = server.calls.find((c) => c.path.endsWith('/secret-requests/sr-1/fulfill'));
    expect(fulfil?.body).toMatchObject({ value: 'sk_live_x' });
  });

  it('decides an approval', async () => {
    server.items = [
      item({
        ref: 'approval:ap1',
        store: 'approval',
        kind: 'approval',
        answerSpec: {
          type: 'approval',
          action: 'restart_vm_agent',
          targetType: 'node',
          targetId: 'n1',
        },
      }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]?.body).toEqual({ decision: 'approve' });
  });

  it('marks a review "Looks good"', async () => {
    server.items = [
      item({ ref: 'ask:r', kind: 'review', blocking: false, answerSpec: { type: 'acknowledge' } }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Looks good' }));
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]?.body).toEqual({});
  });

  it('marks a result "Got it", and a result can be answered with a reply', async () => {
    server.items = [
      item({
        ref: 'ask:res',
        kind: 'result',
        blocking: false,
        title: 'The flaky login test is fixed',
        answerSpec: { type: 'acknowledge' },
      }),
    ];
    installFetch(server);
    renderInbox();
    expect(await screen.findByText('Result')).toBeTruthy();
    // A result is acknowledged, never "Looks good".
    expect(screen.queryByRole('button', { name: 'Looks good' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Got it' }));
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]?.body).toEqual({});
  });

  it('a result offers Got it and no one-shot Reply: replies use the chat composer', async () => {
    server.items = [
      item({
        ref: 'ask:res',
        kind: 'result',
        blocking: false,
        agentState: 'finished',
        canReply: true,
        answerSpec: { type: 'acknowledge' },
      }),
    ];
    installFetch(server);
    renderInbox();
    // Liveness: the result's controls rendered.
    expect(await screen.findByRole('button', { name: 'Got it' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
    expect(screen.queryByLabelText('Your reply')).toBeNull();
    // A finished agent can still be replied to: the reply wakes its chat like a follow-up.
    expect(screen.getByRole('combobox', { name: 'Reply to the agent' })).toBeTruthy();
  });

  it('replies to a result through the reply route, then the item leaves Needs you', async () => {
    server.items = [
      item({
        ref: 'ask:res',
        kind: 'result',
        blocking: false,
        canReply: true,
        answerSpec: { type: 'acknowledge' },
      }),
      item({ ref: 'ask:next' }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Reply to the agent' }), {
      target: { value: 'Do production next week.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));
    expect(
      await screen.findByText('Sent to the agent’s chat. This comes back if it responds.')
    ).toBeTruthy();
    expect(server.calls.find((c) => c.path.endsWith('/reply'))).toMatchObject({
      method: 'POST',
      path: '/api/projects/p1/inbox/items/ask:res/reply',
      body: { content: 'Do production next week.' },
    });
    // No answer was sent: a reply does not close the ask.
    expect(answerCalls(server)).toHaveLength(0);
    // The walk moved on, and the refetched list (the server hides replied items) agrees.
    await waitFor(() => expect(location).toContain('item=ask%3Anext'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Title ask:res/ })).toBeNull());
    expect(screen.getByRole('button', { name: /Title ask:next/ })).toBeTruthy();
  });

  it('shows a replied item again when the agent responds and the list refreshes', async () => {
    server.items = [
      item({
        ref: 'ask:res',
        kind: 'result',
        blocking: false,
        canReply: true,
        answerSpec: { type: 'acknowledge' },
      }),
      item({ ref: 'ask:next' }),
    ];
    installFetch(server);
    const { client } = renderInbox();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Reply to the agent' }), {
      target: { value: 'Do production next week.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));
    await waitFor(() => expect(location).toContain('item=ask%3Anext'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Title ask:res/ })).toBeNull());
    // The server's inbox.changed frame after the agent's response invalidates the inbox.
    server.agentResponded?.('ask:res');
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(await screen.findByRole('button', { name: /Title ask:res/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Title ask:next/ })).toBeTruthy();
  });

  it('keeps the open item and its draft when a live refresh sorts a new item first', async () => {
    // Desktop with no ?item=: the pane opens the first item. A question that sorts above it
    // arriving through a refresh must not swap the pane while the person is typing.
    server.items = [
      item({
        ref: 'ask:res',
        kind: 'result',
        blocking: false,
        agentState: 'finished',
        canReply: true,
        answerSpec: { type: 'acknowledge' },
      }),
    ];
    installFetch(server);
    const { client } = renderInbox();
    const composer = await screen.findByRole('combobox', { name: 'Reply to the agent' });
    fireEvent.change(composer, { target: { value: 'Half-written reply' } });
    server.items = [item({ ref: 'ask:urgent', title: 'Title ask:urgent' }), ...server.items];
    await act(async () => {
      await client.invalidateQueries();
    });
    // Liveness: the new item is listed, and it sorts first.
    const rows = await screen.findAllByRole('button', { name: /Title ask:(urgent|res)/ });
    expect(rows[0]?.textContent).toContain('Title ask:urgent');
    expect(within(itemPane()).getByRole('heading', { name: 'Title ask:res' })).toBeInTheDocument();
    expect(
      (screen.getByRole('combobox', { name: 'Reply to the agent' }) as HTMLTextAreaElement).value
    ).toBe('Half-written reply');
  });

  it('keeps an answered item hidden while the server still lists it unchanged', async () => {
    // A permission answered here reaches the D1 index after a debounce: until then the list
    // still has it, unchanged, and it must not flash back.
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    server.override = (method, path) =>
      method === 'POST' && path.endsWith('/answer')
        ? { status: 200, body: { ref: 'ask:a', outcome: 'answered', agentNotified: true } }
        : undefined;
    installFetch(server);
    const { client } = renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(location).toContain('item=ask%3Ab'));
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(screen.getByRole('button', { name: /Title ask:b/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Title ask:a/ })).toBeNull();
  });

  it('types a different answer beside the options', async () => {
    server.items = [
      item({ ref: 'ask:a', answerSpec: { type: 'options', options: ['Yes'], allowText: true } }),
    ];
    installFetch(server);
    renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /Type a different answer/ }));
    fireEvent.change(screen.getByLabelText('Your answer'), {
      target: { value: 'Only on Fridays' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]?.body).toEqual({ answer: 'Only on Fridays' });
  });

  it('keeps the item and shows the error when an answer fails', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    server.override = (method, path) =>
      method === 'POST' && path.endsWith('/answer')
        ? { status: 500, body: { error: 'INTERNAL', message: 'Agent store unavailable' } }
        : undefined;
    installFetch(server);
    renderInbox();
    fireEvent.click(
      await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('button', {
        name: 'Yes',
      })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Agent store unavailable');
    expect(within(itemPane()).getByRole('heading', { name: 'Title ask:a' })).toBeInTheDocument();
    expect(screen.queryByTestId('inbox-receipt')).not.toBeInTheDocument();
  });
});

describe('InboxPage — when an item is from', () => {
  it('shows the project, the chat it came from and when it arrived at the top of the open item', async () => {
    const createdAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    server.items = [
      item({ ref: 'ask:a', projectName: 'Billing service', topic: 'Retry webhooks', createdAt }),
    ];
    installFetch(server);
    renderInbox(openUrl('ask:a'));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:a' });
    const origin = within(itemPane()).getByTestId('inbox-item-origin');
    expect(origin).toHaveTextContent('Project: Billing service');
    expect(origin).toHaveTextContent('Chat: Retry webhooks');
    // A lone item is not a group: no "1 of 1".
    expect(within(origin).queryByTestId('inbox-stack-counter')).toBeNull();
    const stamp = within(itemPane()).getByTestId('inbox-item-created');
    // The absolute time is on screen (a phone has no hover), not only in the tooltip.
    const absolute = new Date(createdAt).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    expect(stamp).toHaveTextContent(`${absolute} (2h ago)`);
  });

  it('names a project with no name and leaves out a missing chat', async () => {
    server.items = [item({ ref: 'ask:b', projectName: null, topic: null })];
    installFetch(server);
    renderInbox(openUrl('ask:b'));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    const origin = within(itemPane()).getByTestId('inbox-item-origin');
    expect(origin).toHaveTextContent('Unnamed project');
    expect(origin).not.toHaveTextContent('Chat:');
  });

  it('shows how long ago the open item was filed, with the exact time on hover', async () => {
    const createdAt = new Date(Date.now() - 3 * 3_600_000 - 5 * 60_000).toISOString();
    server.items = [item({ ref: 'ask:old', createdAt })];
    installFetch(server);
    renderInbox(openUrl('ask:old'));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:old' });
    const stamp = within(itemPane()).getByTestId('inbox-item-created');
    expect(stamp.tagName).toBe('TIME');
    expect(stamp).toHaveTextContent(/^filed .+ \(3h 5m ago\)$/);
    expect(stamp).toHaveAttribute('datetime', createdAt);
    expect(stamp.getAttribute('title')).toBeTruthy();
    expect(stamp.getAttribute('title')).not.toBe(createdAt);
  });
});

describe('InboxPage — the walk', () => {
  it('answering the last item of a stack lands on the next stack', async () => {
    server.items = [
      item({ ref: 'ask:s1', stackKey: 'chat-1' }),
      item({ ref: 'ask:s2', stackKey: 'chat-1' }),
      item({ ref: 'ask:other', stackKey: 'chat-2', topic: 'Other chat' }),
    ];
    installFetch(server);
    renderInbox(openUrl('ask:s2'));
    expect(await screen.findByTestId('inbox-stack-counter')).toHaveTextContent(
      '2 of 2 in this group'
    );
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:other' });
    await waitFor(() => expect(location).toContain('item=ask%3Aother'));
  });

  it('answering the last item overall lands on the empty state', async () => {
    server.items = [item({ ref: 'ask:only' })];
    installFetch(server);
    renderInbox(openUrl('ask:only'));
    fireEvent.click(
      await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('button', {
        name: 'Yes',
      })
    );
    await screen.findByText('Nothing needs you');
    expect(screen.getByText('You are all caught up.')).toBeInTheDocument();
    await waitFor(() => expect(location).toBe('/inbox'));
  });

  it('on a phone, answering the last item returns to the empty list', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:only' })];
    installFetch(server);
    renderInbox(openUrl('ask:only'));
    fireEvent.click(
      await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('button', {
        name: 'Yes',
      })
    );
    await screen.findByText('Nothing needs you');
    await waitFor(() => expect(location).toBe('/inbox'));
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Sent “Yes”');
  });

  it('closes an item that was answered elsewhere when it opens', async () => {
    server.items = [item({ ref: 'ask:gone' }), item({ ref: 'ask:next' })];
    server.override = (method, path) =>
      method === 'GET' && path.endsWith('/items/ask:gone')
        ? { status: 409, body: { error: 'CONFLICT', message: 'already answered' } }
        : undefined;
    installFetch(server);
    renderInbox(openUrl('ask:gone'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:next',
    });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Already handled somewhere else');
    expect(answerCalls(server)).toHaveLength(0);
  });

  it('closes an item whose answer finds it already closed', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    server.override = (method, path) =>
      method === 'POST' && path.endsWith('/ask:a/answer')
        ? { status: 409, body: { error: 'CONFLICT', message: 'already answered' } }
        : undefined;
    installFetch(server);
    renderInbox();
    fireEvent.click(
      await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('button', {
        name: 'Yes',
      })
    );
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Already handled somewhere else');
  });

  it('closes an item again when it is reopened and then closed elsewhere a second time', async () => {
    const t = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 0, minutes)).toISOString();
    server.items = [item({ ref: 'ask:a', updatedAt: t(1) }), item({ ref: 'ask:b' })];
    let detail = item({ ref: 'ask:a', status: 'answered', updatedAt: t(2) });
    server.override = (method, path) =>
      method === 'GET' && path.endsWith('/items/ask:a')
        ? { status: 200, body: { item: detail, context: null } }
        : undefined;
    installFetch(server);
    const { client } = renderInbox(openUrl('ask:a'));
    // First closure elsewhere: the walk moves on.
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:b',
    });
    // Reopened elsewhere: it is listed again, changed, and the person opens it.
    server.items = [item({ ref: 'ask:a', updatedAt: t(3) }), item({ ref: 'ask:b' })];
    detail = server.items[0]!;
    await act(async () => {
      await client.invalidateQueries();
    });
    fireEvent.click(await screen.findByRole('button', { name: /Title ask:a/ }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:a' });
    // Closed elsewhere a second time: handled again, not skipped as already seen.
    detail = item({ ref: 'ask:a', status: 'answered', updatedAt: t(4) });
    await act(async () => {
      await client.invalidateQueries();
    });
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Already handled somewhere else');
  });

  it('a refetch keeps the open item mounted', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    const { client } = renderInbox();
    const heading = await within(
      await screen.findByRole('region', { name: 'Inbox item' })
    ).findByRole('heading', {
      name: 'Title ask:a',
    });
    const before = server.calls.length;
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(server.calls.length).toBeGreaterThan(before));
    expect(within(itemPane()).getByRole('heading', { name: 'Title ask:a' })).toBe(heading);
  });
});

describe('InboxPage — archive', () => {
  it('Undo inside the window sends nothing and brings the item back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:a' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 1_000);
    });
    expect(archiveCalls(server)).toHaveLength(0);
  });

  it('sends the archive when the window ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Archived');
    expect(archiveCalls(server)).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 100);
    });
    await waitFor(() => expect(archiveCalls(server)).toHaveLength(1));
    expect(archiveCalls(server)[0]).toMatchObject({
      method: 'POST',
      path: '/api/projects/p1/inbox/items/ask:a/archive',
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('a pending archive is still sent when the page unmounts', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    const { unmount } = renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    expect(archiveCalls(server)).toHaveLength(0);
    unmount();
    await waitFor(() => expect(archiveCalls(server)).toHaveLength(1));
    expect(archiveCalls(server)[0]?.keepalive).toBe(true);
  });

  it('a pending archive is sent when the tab is closed (pagehide)', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(() => expect(archiveCalls(server)).toHaveLength(1));
    expect(archiveCalls(server)[0]?.keepalive).toBe(true);
  });

  it('a failed archive brings the item back with the error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    server.override = (method, path) =>
      method === 'POST' && path.endsWith('/archive')
        ? { status: 403, body: { error: 'FORBIDDEN', message: 'Agent wake not allowed' } }
        : undefined;
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 100);
    });
    expect(await screen.findByTestId('inbox-receipt')).toHaveTextContent('Agent wake not allowed');
    expect(screen.getByRole('button', { name: /Title ask:a/ })).toBeInTheDocument();
  });
});

describe('InboxPage — archiving a permission declined by a reply', () => {
  const declined = (ref: string, canReply: boolean) =>
    item({
      ref,
      store: 'attention',
      kind: 'permission',
      status: 'done',
      canAct: false,
      canReply,
      answerSpec: { type: 'interaction', interactionId: null, interactionKind: 'permission' },
    });

  it('offers Archive once the agent has responded, and sends it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [declined('attention:s1:m1', true), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title attention:s1:m1',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 100);
    });
    await waitFor(() => expect(archiveCalls(server)).toHaveLength(1));
    expect(archiveCalls(server)[0]).toMatchObject({
      method: 'POST',
      path: '/api/projects/p1/inbox/items/attention:s1:m1/archive',
    });
  });

  it('a done permission that was not declined by a reply has no Archive', async () => {
    server.items = [declined('attention:s2:m2', false)];
    installFetch(server);
    renderInbox();
    // Liveness: the item rendered before asserting the button is absent.
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title attention:s2:m2',
    });
    expect(screen.queryByRole('button', { name: /^Archive(?!d)/ })).not.toBeInTheDocument();
  });
});

describe('InboxPage — navigation, filters and freshness', () => {
  it('steps with previous / next and goes back to the list on a phone', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' }), item({ ref: 'ask:c' })];
    installFetch(server);
    renderInbox(openUrl('ask:b'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:b',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Next item' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:c' });
    expect(screen.getByRole('button', { name: 'Next item' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous item' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    fireEvent.click(screen.getByRole('button', { name: 'Back to inbox' }));
    await waitFor(() => expect(location).toBe('/inbox'));
    expect(answerCalls(server)).toHaveLength(0);
  });

  it('a chip filters the list on the server', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox();
    await screen.findByRole('button', { name: /Title ask:a/ });
    fireEvent.click(screen.getByRole('button', { name: /^Blocking/ }));
    await waitFor(() => expect(location).toBe('/inbox?filter=blocking'));
    await waitFor(() =>
      expect(server.calls.some((c) => c.path === '/api/inbox' && c.method === 'GET')).toBe(true)
    );
    expect(screen.getByRole('button', { name: /^Blocking/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('an item archived this session is listed under the Archived chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(screen.getByRole('button', { name: /^Archive(?!d)/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 100);
    });
    await waitFor(() => expect(archiveCalls(server)).toHaveLength(1));
    // Archived is a chip in the filter row, one tap away, not behind a menu.
    expect(screen.queryByRole('button', { name: 'More filters' })).toBeNull();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Inbox filters' })).getByRole('button', {
        name: 'Archived',
      })
    );
    expect(await screen.findByRole('button', { name: /Title ask:a/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Archived/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    // The count line names the view, since below lg the chip is an icon.
    expect(screen.getByText(/^Archived · \d+ items?$/)).toBeInTheDocument();
  });

  it("keeps the page's purpose behind the ? instead of a subtitle", async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox('/projects/p1/inbox');
    await screen.findByRole('button', { name: /Title ask:a/ });
    // Liveness: the header rendered its title and chips while the explanation stays hidden.
    expect(screen.getAllByRole('heading', { level: 1, name: 'Inbox' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('group', { name: 'Inbox filters' })).toBeInTheDocument();
    const purpose = 'What your agents need from you in Acme.';
    expect(screen.queryByText(purpose)).not.toBeInTheDocument();

    const help = screen.getByRole('button', { name: 'About the inbox' });
    expect(help).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(help);
    expect(help).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('note')).toHaveTextContent(purpose);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText(purpose)).not.toBeInTheDocument();
    expect(help).toHaveFocus();

    fireEvent.click(help);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText(purpose)).not.toBeInTheDocument();

    // Focus moving into the note keeps it open; tabbing on to the chips closes it.
    fireEvent.click(help);
    const note = screen.getByRole('note');
    fireEvent.blur(help, { relatedTarget: note });
    expect(screen.getByRole('note')).toHaveTextContent(purpose);
    fireEvent.blur(help, { relatedTarget: screen.getByRole('button', { name: /^Needs you/ }) });
    expect(screen.queryByText(purpose)).not.toBeInTheDocument();
  });

  it('refreshes on window focus, without polling', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox();
    await screen.findByRole('button', { name: /Title ask:a/ });
    const countCalls = () => server.calls.filter((c) => c.path === '/api/inbox/count').length;
    const before = countCalls();
    act(() => {
      // TanStack's focus manager listens for `visibilitychange` on window.
      window.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(countCalls()).toBeGreaterThan(before));
    const { inboxCountQueryOptions, inboxListQueryOptions, inboxItemQueryOptions } =
      await import('../../../src/lib/query-options');
    expect(inboxCountQueryOptions('u', null).refetchInterval).toBeUndefined();
    expect(inboxListQueryOptions('u', null, 'needs_you').refetchInterval).toBeUndefined();
    expect(inboxItemQueryOptions('u', 'p', 'r').refetchInterval).toBeUndefined();
  });

  it('a refetch keeps the list rows mounted', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    const { client } = renderInbox();
    const row = await screen.findByRole('button', { name: /Title ask:b/ });
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(screen.getByRole('button', { name: /Title ask:b/ })).toBe(row);
  });

  it('closes an item whose fresh read says it is no longer open', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    server.override = (method, path) =>
      method === 'GET' && path.endsWith('/items/ask:a')
        ? {
            status: 200,
            body: { item: item({ ref: 'ask:a', status: 'answered' }), context: null },
          }
        : undefined;
    installFetch(server);
    renderInbox(openUrl('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:b',
    });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Already handled somewhere else');
  });
});

describe('InboxPage — focus', () => {
  it('moves focus to the next item after answering, and to the row after Back on a phone', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox(openUrl('ask:a'));
    const first = await within(
      await screen.findByRole('region', { name: 'Inbox item' })
    ).findByRole('heading', { name: 'Title ask:a' });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    const next = await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    await waitFor(() => expect(document.activeElement).toBe(next));
    fireEvent.click(screen.getByRole('button', { name: 'Back to inbox' }));
    await waitFor(() =>
      expect((document.activeElement as HTMLElement | null)?.dataset.inboxRefs).toBe('ask:b')
    );
  });

  it("does not steal focus for desktop's default first item", async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(document.activeElement).toBe(document.body);
  });
});

describe('InboxPage — error items and malformed rows', () => {
  const errorItem = () =>
    item({
      ref: 'ask:err',
      kind: 'error',
      blocking: false,
      agentState: 'not_started',
      // Slice E's answer spec, read at runtime (older shared types do not name it).
      answerSpec: {
        type: 'actions',
        actions: [
          { id: 'retry', label: 'Retry' },
          { id: 'open_chat', label: 'Open chat' },
        ],
      } as unknown as InboxItem['answerSpec'],
    });

  it('runs the primary action through the answer route', async () => {
    server.items = [errorItem()];
    installFetch(server);
    renderInbox();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    await screen.findByText('Nothing needs you');
    expect(answerCalls(server)[0]).toMatchObject({
      path: '/api/projects/p1/inbox/items/ask:err/answer',
      body: { action: 'retry' },
    });
  });

  it('opens the chat without calling the server for Open chat', async () => {
    server.items = [errorItem()];
    installFetch(server);
    renderInbox();
    const pinned = await screen.findByTestId('inbox-answer-controls');
    fireEvent.click(within(pinned).getByRole('button', { name: 'Open chat' }));
    await waitFor(() => expect(location).toBe('/projects/p1/chat/s1'));
    expect(answerCalls(server)).toHaveLength(0);
  });

  it('skips a malformed row and keeps the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    server.items = [
      { ref: 'ask:broken', title: 42 } as unknown as InboxItem,
      item({ ref: 'ask:ok' }),
    ];
    installFetch(server);
    renderInbox();
    expect(await screen.findByRole('button', { name: /Title ask:ok/ })).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('InboxPage — opened from the Project Overview (slice F2)', () => {
  const fromOverview = (ref: string) =>
    `/projects/p1/inbox?${new URLSearchParams({ item: ref, from: 'overview' }).toString()}`;

  it('on a phone, Back from the item returns to the Overview, not the inbox list (fresh tab: replace)', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox(fromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(screen.queryByRole('button', { name: 'Back to inbox' })).not.toBeInTheDocument();
    // The item pane's arrow (the header, with its own button, is hidden by CSS on a phone).
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Back to Overview' }));
    await waitFor(() => expect(location).toBe('/projects/p1/overview'));
  });

  it('answering moves to the next item and keeps the way back to the Overview', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox(fromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Sent “Yes”');
    await waitFor(() => expect(location).toContain('from=overview'));
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Back to Overview' }));
    await waitFor(() => expect(location).toBe('/projects/p1/overview'));
  });

  it('on desktop, the header offers the way back beside the list (fresh tab: replace)', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox(fromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(
      within(screen.getByRole('banner')).getByRole('button', { name: 'Back to Overview' })
    );
    await waitFor(() => expect(location).toBe('/projects/p1/overview'));
  });

  /** The Overview's entry, then the item the Overview pushed (with the state it pushes). */
  const pushedFromOverview = (ref: string): Entry[] => [
    '/projects/p1/overview?entry=overview',
    {
      pathname: '/projects/p1/inbox',
      search: `?${new URLSearchParams({ item: ref, from: 'overview' }).toString()}`,
      state: { samOverviewBehind: true },
    },
  ];

  it('pops back to the Overview entry it came from, even after answering moved on', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox(pushedFromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    await waitFor(() => expect(location).toContain('item=ask%3Ab'));
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Back to Overview' }));
    // The marker query exists only on the original Overview entry: this was a pop, not a push.
    await waitFor(() => expect(location).toBe('/projects/p1/overview?entry=overview'));
  });

  it('on desktop, after opening another row, Back goes to the Overview, not the first item', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    renderInbox(pushedFromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    // Opening a row pushes a new entry, whose previous entry is item a, not the Overview.
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Inbox list' })).getByRole('button', {
        name: /Title ask:b/,
      })
    );
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    const header = screen.getByRole('banner');
    fireEvent.click(within(header).getByRole('button', { name: 'Back to Overview' }));
    await waitFor(() => expect(location).toBe('/projects/p1/overview'));
  });

  it('browsing by chip drops the way back: Back returns to the list again', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox(fromOverview('ask:a'));
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(
      within(screen.getByRole('banner')).getByRole('button', { name: 'Back to Overview' })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Blocking/ }));
    await waitFor(() => expect(location).toContain('filter=blocking'));
    expect(location).not.toContain('from=');
    expect(screen.queryByRole('button', { name: 'Back to Overview' })).not.toBeInTheDocument();
  });

  it('the cross-project inbox never offers Back to Overview', async () => {
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox(
      `/inbox?${new URLSearchParams({ item: 'ask:a', project: 'p1', from: 'overview' }).toString()}`
    );
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(screen.queryByRole('button', { name: 'Back to Overview' })).not.toBeInTheDocument();
  });

  it('answering marks the Overview read stale, so Running now is fresh on the way back', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    const { client } = renderInbox(fromOverview('ask:a'));
    const overviewKey = ['auth', 'user-1', 'project-overview', 'p1'];
    client.setQueryData(overviewKey, { projectId: 'p1' });
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(client.getQueryState(overviewKey)?.isInvalidated).toBe(false);
    fireEvent.click(within(itemPane()).getByRole('button', { name: 'Yes' }));
    await within(itemPane()).findByRole('heading', { name: 'Title ask:b' });
    expect(client.getQueryState(overviewKey)?.isInvalidated).toBe(true);
  });

  it('opened from the inbox itself, Back stays in the inbox (control)', async () => {
    mobile.value = true;
    server.items = [item({ ref: 'ask:a' })];
    installFetch(server);
    renderInbox(`/projects/p1/inbox?item=ask%3Aa`);
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:a',
    });
    expect(screen.queryByRole('button', { name: 'Back to Overview' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to inbox' }));
    await waitFor(() => expect(location).toBe('/projects/p1/inbox'));
  });
});

describe('InboxPage — the item as a conversation', () => {
  const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
  const reply = (id: string, content: string, minutes: number) => ({
    id,
    content,
    createdAt: minutesAgo(minutes),
    userId: 'user-1',
    attachments: [],
  });
  const response = (id: string, body: string, minutes: number) => ({
    id,
    itemId: 'q',
    author: { kind: 'agent' as const, id: 'agent', name: 'Agent' },
    body,
    status: 'open' as const,
    createdAt: minutesAgo(minutes),
    updatedAt: minutesAgo(minutes),
    replies: [],
    links: [],
  });
  const empty = {
    replies: [],
    responses: [],
    updates: [],
    nextUpdateCursor: null,
    nextReplyCursor: null,
    nextResponseCursor: null,
    hasMore: false,
  };
  const turnOrder = () =>
    Array.from(
      itemPane().querySelectorAll(
        '[data-testid="inbox-ask"], [data-testid="inbox-reply"], [data-testid="inbox-response"]'
      )
    ).map((node) => node.getAttribute('data-testid'));

  it('shows the ask, then replies and responses in time order, with the controls on the latest response', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = {
      'ask:q': {
        ...empty,
        // Pages arrive grouped by stream, not in time order.
        replies: [
          reply('m1', 'Per node or per project?', 30),
          reply('m2', 'And mid-retry nodes?', 10),
        ],
        responses: [
          response('c1', 'Per project keeps the count.', 20),
          response('c2', 'Mid-retry nodes **keep their count**.', 5),
        ],
      },
    };
    installFetch(server);
    renderInbox();
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByText(
      'And mid-retry nodes?'
    );
    expect(turnOrder()).toEqual([
      'inbox-ask',
      'inbox-reply',
      'inbox-response',
      'inbox-reply',
      'inbox-response',
    ]);
    // One set of controls, on the newest agent turn.
    const [, , , , latest] = itemPane().querySelectorAll(
      '[data-testid="inbox-ask"], [data-testid="inbox-reply"], [data-testid="inbox-response"]'
    );
    expect(within(latest as HTMLElement).getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Yes' })).toHaveLength(1);
    expect(
      within(screen.getByTestId('inbox-ask')).queryByRole('button', { name: 'Yes' })
    ).toBeNull();
  });

  it('keeps the controls inside the ask while the agent has not responded', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = { 'ask:q': { ...empty, replies: [reply('m1', 'Hmm?', 3)] } };
    installFetch(server);
    renderInbox();
    await screen.findByText('Hmm?');
    expect(
      within(screen.getByTestId('inbox-ask')).getByRole('button', { name: 'Yes' })
    ).toBeTruthy();
  });

  it('reads later responses straight away, so the controls land on the newest one', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = {
      'ask:q': {
        ...empty,
        responses: [response('c1', 'First response', 20)],
        nextResponseCursor: 7,
        hasMore: true,
      },
    };
    server.conversationPages = {
      '|7': { ...empty, responses: [response('c2', 'A later response', 2)] },
    };
    installFetch(server);
    renderInbox();
    const later = await screen.findByText('A later response');
    // The answer buttons sit on the newest response, not on the first page's.
    const latestTurn = later.closest('[data-testid="inbox-response"]') as HTMLElement;
    expect(within(latestTurn).getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Yes' })).toHaveLength(1);
    const continuation = (fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls
      .map(([input]) => new URL(typeof input === 'string' ? input : input.toString()))
      .find((url) => url.searchParams.has('responseCursor'));
    expect(continuation?.searchParams.get('responseCursor')).toBe('7');
    // The exhausted reply stream is not restarted, and no transcript context is re-read.
    expect(continuation?.searchParams.has('replyCursor')).toBe(false);
    expect(continuation?.searchParams.has('context')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Show more of the conversation' })).toBeNull();
  });

  it('reads earlier replies only when asked, with only the reply cursor', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = {
      'ask:q': {
        ...empty,
        replies: [reply('m2', 'A recent reply', 5)],
        nextReplyCursor: 'cur-1',
        hasMore: true,
      },
    };
    server.conversationPages = {
      'cur-1|': { ...empty, replies: [reply('m1', 'An early reply', 50)] },
    };
    installFetch(server);
    renderInbox();
    await screen.findByText('A recent reply');
    expect(screen.queryByText('An early reply')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more of the conversation' }));
    await screen.findByText('An early reply');
    const continuation = (fetch as unknown as { mock: { calls: [RequestInfo | URL][] } }).mock.calls
      .map(([input]) => new URL(typeof input === 'string' ? input : input.toString()))
      .find((url) => url.searchParams.has('replyCursor'));
    expect(continuation?.searchParams.get('replyCursor')).toBe('cur-1');
    expect(continuation?.searchParams.has('responseCursor')).toBe(false);
    // In time order: the earlier reply first.
    const replies = screen.getAllByTestId('inbox-reply').map((node) => node.textContent);
    expect(replies[0]).toContain('An early reply');
  });

  it('shows a reply without the file list the chat appends for the agent', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true, sessionId: 's-reply' })];
    server.conversations = {
      'ask:q': {
        ...empty,
        replies: [
          {
            ...reply(
              'm1',
              `See the graph.${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/u1/retry-graph.png\` (240000 bytes, image/png)\n${ATTACHED_FILES_SECTION_END}`,
              4
            ),
            attachments: [
              {
                uploadId: 'u1',
                filename: 'retry-graph.png',
                size: 240_000,
                contentType: 'image/png',
              },
            ],
          },
        ],
      },
    };
    installFetch(server);
    renderInbox();
    await screen.findByText('See the graph.');
    // The picture is a thumbnail named by its file.
    expect(screen.getByTestId('sent-attachment').getAttribute('title')).toBe('retry-graph.png');
    // Read from the item's own chat, where the reply's files are kept.
    await waitFor(() =>
      expect(
        screen.getByTestId('sent-attachment').querySelector('img')?.getAttribute('src')
      ).toContain('/api/projects/p1/sessions/s-reply/attachments/u1')
    );
    expect(screen.queryByText(/Attached Files/)).toBeNull();
  });

  it("opens an item's Context as chat messages of that item's own chat", async () => {
    // The item's project and chat differ from every default here, so a file read from any other
    // chat would show in the address.
    server.items = [item({ ref: 'ask:q', projectId: 'p-ctx', sessionId: 's-ctx' })];
    server.contexts = {
      'ask:q': {
        before: [
          {
            id: 'm1',
            role: 'user',
            content: 'Compare **these**',
            createdAt: Date.now() - 60_000,
            truncated: false,
            toolMetadata: {
              attachments: [
                {
                  uploadId: 'U-PIC',
                  filename: 'chart.png',
                  size: 40_000,
                  contentType: 'image/png',
                },
              ],
            },
          },
          {
            id: 'm2',
            role: 'assistant',
            content: 'A long reply that was cut',
            createdAt: Date.now() - 30_000,
            truncated: true,
          },
        ],
        since: { messages: [], activityCount: 0, truncated: false },
      },
    };
    installFetch(server);
    renderInbox(openUrl('ask:q', 'p-ctx'));
    const pane = within(await screen.findByRole('region', { name: 'Inbox item' }));

    fireEvent.click(await pane.findByRole('button', { name: /^Context\s*2 messages before/ }));

    const body = within(await pane.findByTestId('inbox-context-messages', {}, { timeout: 15_000 }));
    expect(body.getByText('these').tagName).toBe('STRONG');
    await waitFor(() =>
      expect(
        body.getByTestId('sent-attachment').querySelector('img')?.getAttribute('src')
      ).toContain('/api/projects/p-ctx/sessions/s-ctx/attachments/U-PIC')
    );
    expect(body.getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
      'href',
      '/projects/p-ctx/chat/s-ctx'
    );
  });

  it('says a reply declines a pending permission, and sends it through the reply route', async () => {
    server.items = [
      item({
        ref: 'attention:s1:m1',
        store: 'attention',
        kind: 'permission',
        canReply: true,
        answerSpec: { type: 'interaction', interactionId: 'int-1', interactionKind: 'permission' },
      }),
    ];
    installFetch(server);
    renderInbox();
    expect(await screen.findByRole('button', { name: 'Allow once' })).toBeTruthy();
    // Said before sending, once there is something to send (it would otherwise cover the
    // permission's own buttons on a phone).
    expect(screen.queryByTestId('inbox-reply-declines')).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Reply to the agent' }), {
      target: { value: 'Not on production.' },
    });
    expect(screen.getByTestId('inbox-reply-declines').textContent).toContain(
      'Sending declines this request'
    );
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));
    expect(
      await screen.findByText(
        'Declined and sent to the agent’s chat. This comes back if it responds.'
      )
    ).toBeTruthy();
    expect(server.calls.find((c) => c.path.endsWith('/reply'))?.body).toEqual({
      content: 'Not on production.',
    });
  });

  it('keeps a settled, declined permission open as a conversation: no buttons, still a composer', async () => {
    const settled = item({
      ref: 'attention:s1:m1',
      store: 'attention',
      kind: 'permission',
      status: 'done',
      canAct: false,
      canReply: true,
      answerSpec: { type: 'interaction', interactionId: 'int-1', interactionKind: 'permission' },
    });
    server.items = [settled];
    server.conversations = {
      'attention:s1:m1': {
        ...empty,
        replies: [reply('m1', 'Not on production.', 9)],
        responses: [response('c1', 'Understood, I will use staging.', 4)],
      },
    };
    installFetch(server);
    renderInbox(openUrl('attention:s1:m1'));
    // Liveness: the conversation and the composer rendered.
    await screen.findByText('Understood, I will use staging.');
    expect(screen.getByRole('combobox', { name: 'Reply to the agent' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByText(/This item is done/)).toBeNull();
    // The settled item is not mistaken for one closed elsewhere: no stale receipt, still open.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Already handled somewhere else')).toBeNull();
    expect(location).toContain('item=attention');
    expect(screen.queryByTestId('inbox-reply-declines')).toBeNull();
  });

  it('shows no composer when the item cannot be replied to', async () => {
    server.items = [item({ ref: 'ask:q', canReply: false })];
    installFetch(server);
    renderInbox();
    expect(await screen.findByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Reply to the agent' })).toBeNull();
  });

  it('lists a replied item under Archived as with the agent, and a reply there keeps it open', async () => {
    server.items = [
      item({
        ref: 'ask:q',
        canReply: true,
        withAgent: true,
        latestReply: {
          userId: 'user-1',
          name: 'Dana',
          messageId: 'm1',
          repliedAt: new Date(minutesAgo(2)).toISOString(),
        },
      }),
    ];
    installFetch(server);
    renderInbox('/inbox?filter=archived');
    const hint = await screen.findByTestId('inbox-reply-hint');
    expect(hint.textContent).toContain('With the agent');
    expect(hint.textContent).toMatch(/You replied \d+m ago/);
    fireEvent.click(screen.getByRole('button', { name: /Title ask:q/ }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Reply to the agent' }), {
      target: { value: 'One more thing.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Send/ }));
    await screen.findByText('Sent to the agent’s chat. This comes back if it responds.');
    // It stays open in Archived and the refetched conversation shows the reply.
    expect(await within(itemPane()).findByText('One more thing.')).toBeTruthy();
    expect(location).toContain('item=ask%3Aq');
  });

  it('marks an item the agent responded on with a green dot and who replied', async () => {
    server.items = [
      item({
        ref: 'ask:q',
        canReply: true,
        withAgent: false,
        latestReply: {
          userId: 'user-2',
          name: 'Dana Reyes',
          messageId: 'm1',
          repliedAt: new Date(minutesAgo(65)).toISOString(),
        },
      }),
    ];
    installFetch(server);
    renderInbox();
    const hint = await screen.findByTestId('inbox-reply-hint');
    expect(hint.textContent).toContain('The agent responded');
    expect(hint.textContent).toContain('Dana Reyes replied');
    expect(hint.textContent).not.toContain('With the agent');
  });

  it('opens at the latest response, and announces one that arrives while the item is open', async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      // Only conversation turns: the filter chips scroll themselves into view too.
      const turn = this.getAttribute('data-testid');
      if (turn?.startsWith('inbox-')) scrolled.push(turn);
    };
    try {
      server.items = [item({ ref: 'ask:q', canReply: true })];
      server.conversations = {
        'ask:q': { ...empty, responses: [response('c1', 'First response', 20)] },
      };
      installFetch(server);
      const { client } = renderInbox();
      await screen.findByText('First response');
      await waitFor(() => expect(scrolled).toEqual(['inbox-response']));
      // The first read is not news.
      expect(screen.queryByText('The agent responded on this item.')).toBeNull();
      // The agent responds again; the item refetches (socket invalidation in the app).
      server.conversations['ask:q'] = {
        ...empty,
        responses: [response('c1', 'First response', 20), response('c2', 'Second response', 1)],
      };
      await act(async () => {
        await client.invalidateQueries();
      });
      await screen.findByText('Second response');
      await waitFor(() =>
        expect(screen.getByText('The agent responded on this item.')).toBeTruthy()
      );
      // A refetch never moves the reader again.
      expect(scrolled).toEqual(['inbox-response']);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('sends attachments with the reply, and a files-only reply gets the chat’s default text', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true }), item({ ref: 'ask:next' })];
    installFetch(server);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/tasks/request-upload'))
        return json(200, { uploadId: 'up-1', uploadUrl: 'https://r2.example.com/put/up-1' });
      return base(input, init);
    });
    // The R2 PUT goes through XMLHttpRequest with progress events.
    class FakeXhr {
      upload = { addEventListener() {} };
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      status = 200;
      open() {}
      setRequestHeader() {}
      send() {
        setTimeout(() => this.onload?.(), 0);
      }
      addEventListener(type: string, listener: () => void) {
        if (type === 'load') this.onload = listener;
        if (type === 'error') this.onerror = listener;
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const { container } = renderInbox();
    await screen.findByRole('combobox', { name: 'Reply to the agent' });
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="inbox-reply-composer"] input[type=file]'
    )!;
    fireEvent.change(input, {
      target: { files: [new File(['graph'], 'retry-graph.png', { type: 'image/png' })] },
    });
    const send = screen.getByRole('button', { name: /^Send/ });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await screen.findByText('Sent to the agent’s chat. This comes back if it responds.');
    expect(server.calls.find((c) => c.path.endsWith('/reply'))?.body).toEqual({
      content: 'Please read the attached files.',
      attachments: [
        { uploadId: 'up-1', filename: 'retry-graph.png', size: 5, contentType: 'image/png' },
      ],
    });
  });

  it('shows a closed item opened by link (a chat "Re:" chip) instead of closing it', async () => {
    server.items = [
      item({ ref: 'ask:done', status: 'answered', canAct: false, canReply: false }),
      item({ ref: 'ask:open' }),
    ];
    // The resolved item is no longer listed, as on the server.
    server.override = (method, path) =>
      method === 'GET' && /\/inbox$/.test(path)
        ? { status: 200, body: { items: [server.items[1]], nextCursor: null, skipped: 0 } }
        : undefined;
    installFetch(server);
    renderInbox('/projects/p1/inbox?item=ask%3Adone');
    await within(await screen.findByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:done',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Already handled somewhere else')).toBeNull();
    expect(location).toContain('item=ask%3Adone');
    expect(screen.getByText('This item is answered.')).toBeTruthy();
  });

  it('still closes a listed item that was answered elsewhere', async () => {
    server.items = [item({ ref: 'ask:a' }), item({ ref: 'ask:b' })];
    installFetch(server);
    const { client } = renderInbox(openUrl('ask:a'));
    await screen.findByRole('button', { name: /Title ask:a/ });
    // A teammate answers it: the item read now says answered.
    server.items[0] = { ...server.items[0]!, status: 'answered' };
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(await screen.findByText('Already handled somewhere else')).toBeTruthy();
  });

  it('re-reads an open item while the reply is with the agent, so its response shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:q', canReply: true, withAgent: true })];
    installFetch(server);
    renderInbox('/inbox?filter=archived&item=ask%3Aq&project=p1');
    await screen.findByRole('heading', { name: 'Title ask:q' });
    const reads = () =>
      server.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/items/ask:q')).length;
    const before = reads();
    server.conversations = {
      'ask:q': { ...empty, responses: [response('c1', 'Here is my answer.', 0)] },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(await screen.findByText('Here is my answer.')).toBeTruthy();
  });

  it('shows a person’s comment in an agent response thread as theirs', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = {
      'ask:q': {
        ...empty,
        responses: [
          {
            ...response('c1', 'Agent says hi.', 5),
            replies: [
              {
                id: 'f1',
                author: { kind: 'user' as const, id: 'u2', name: 'Dana Reyes' },
                body: 'Thanks, noted.',
                createdAt: minutesAgo(4),
              },
            ],
          },
        ],
      },
    };
    installFetch(server);
    renderInbox();
    const comment = await screen.findByTestId('inbox-response-person-comment');
    expect(comment.textContent).toContain('Dana Reyes commented');
    expect(comment.textContent).toContain('Thanks, noted.');
    // Not under the agent's avatar or its "The agent responded" label.
    expect(comment.closest('[data-testid="inbox-response"]')).toBeNull();
  });

  it('places a follow-up in a thread by its own time, after later turns', async () => {
    server.items = [item({ ref: 'ask:q', canReply: true })];
    server.conversations = {
      'ask:q': {
        ...empty,
        replies: [reply('m1', 'A reply in between', 10)],
        responses: [
          {
            ...response('c1', 'Old response', 30),
            replies: [
              {
                id: 'f1',
                author: { kind: 'agent' as const, id: 'agent' },
                body: 'A late follow-up',
                createdAt: minutesAgo(2),
              },
            ],
          },
        ],
      },
    };
    installFetch(server);
    renderInbox();
    await screen.findByText('A late follow-up');
    const order = Array.from(
      itemPane().querySelectorAll('[data-testid="inbox-reply"], [data-testid="inbox-response"]')
    ).map((node) => node.textContent ?? '');
    expect(
      order.map((text) =>
        text.includes('Old response') ? 'old' : text.includes('in between') ? 'reply' : 'late'
      )
    ).toEqual(['old', 'reply', 'late']);
    // The controls follow the newest agent turn: the follow-up.
    const late = screen
      .getByText('A late follow-up')
      .closest('[data-testid="inbox-response"]') as HTMLElement;
    expect(within(late).getByRole('button', { name: 'Yes' })).toBeTruthy();
  });
});
