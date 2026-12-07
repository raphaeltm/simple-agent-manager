/**
 * Inbox batch triage (task 2026-12-07-inbox-batch-triage), driven through the real Inbox page with
 * the network mocked only at `fetch`: the list is read page by page as the server pages it, the
 * filters narrow it, selections are made the way a person makes them (icon tap, Shift, group,
 * Select all, a cleanup), and Archive is observed as the exact archive requests the server gets
 * after the Undo window, never as component state.
 */
import type { InboxItem } from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/hooks/useIsMobile', () => ({ useIsMobile: () => mobile.value }));
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

// A small cap keeps the cap tests to a few hundred jsdom rows (500 timed out on a slow CI runner),
// and 150 is not a multiple of the 100-item page, so the overshooting final page is exercised too.
// Set before the imports below, which read it at module load.
vi.stubEnv('VITE_INBOX_LIST_MAX_ITEMS', '150');

const { InboxPage } = await import('../../../src/pages/inbox/InboxPage');
const { INBOX_ARCHIVE_UNDO_MS, INBOX_ARCHIVE_CONCURRENCY } =
  await import('../../../src/components/inbox/usePendingArchive');
const { INBOX_LIST_PAGE_SIZE, INBOX_LIST_MAX_ITEMS } =
  await import('../../../src/components/inbox/useInboxWalk');
const { INBOX_ARCHIVE_KEEPALIVE_MAX } =
  await import('../../../src/components/inbox/usePendingArchive');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function item(overrides: Partial<InboxItem> & { ref: string }): InboxItem {
  return {
    store: 'ask',
    kind: 'result',
    projectId: 'p1',
    projectName: 'Acme',
    sessionId: `s-${overrides.ref}`,
    topic: `Chat ${overrides.ref}`,
    taskId: 't1',
    stackKey: overrides.ref,
    title: `Title ${overrides.ref}`,
    body: null,
    blocking: false,
    agentState: 'finished',
    status: 'open',
    createdAt: new Date(Date.now() - HOUR).toISOString(),
    updatedAt: new Date(Date.now() - HOUR).toISOString(),
    failureCount: null,
    expiresAt: null,
    dueAt: null,
    answerSpec: { type: 'acknowledge' },
    links: [],
    canAct: true,
    untrustedContent: true,
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  search: URLSearchParams;
  keepalive: boolean;
}

interface Server {
  items: InboxItem[];
  calls: Call[];
  /** Page size the fake server uses when the client sends no limit. */
  pageSize: number;
  /** Archive responses to fail, by ref: the HTTP status to return. */
  failArchive?: Record<string, number>;
  /** Hold archive responses until released (concurrency checks). */
  gate?: Promise<void>;
  inFlight: number;
  maxInFlight: number;
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fake inbox server: cursor paging like `listInbox`, per-item archive like the route. */
function installFetch(server: Server) {
  const closed = new Set<string>();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = decodeURIComponent(url.pathname);
      server.calls.push({
        method,
        path,
        search: url.searchParams,
        keepalive: init?.keepalive === true,
      });
      const open = server.items.filter((candidate) => !closed.has(candidate.ref));
      if (method === 'GET' && /\/inbox\/count$/.test(path))
        return json(200, { needsYou: open.length, blocking: 0 });
      if (method === 'GET' && /\/inbox$/.test(path)) {
        if (url.searchParams.get('filter') !== 'needs_you')
          return json(200, { items: [], nextCursor: null, skipped: 0 });
        const limit = Number(url.searchParams.get('limit') ?? server.pageSize);
        const start = Number(url.searchParams.get('cursor') ?? 0);
        const pageItems = open.slice(start, start + limit);
        const next = start + limit < open.length ? String(start + limit) : null;
        return json(200, { items: pageItems, nextCursor: next, skipped: 0 });
      }
      const archive = path.match(/\/inbox\/items\/(.+)\/archive$/);
      if (archive && method === 'POST') {
        server.inFlight += 1;
        server.maxInFlight = Math.max(server.maxInFlight, server.inFlight);
        if (server.gate) await server.gate;
        server.inFlight -= 1;
        const failure = server.failArchive?.[archive[1]!];
        if (failure)
          return json(failure, {
            error: failure === 409 ? 'CONFLICT' : 'INTERNAL',
            message:
              failure === 409 ? 'This inbox item was already answered or closed' : 'Archive failed',
          });
        closed.add(archive[1]!);
        return json(200, { ref: archive[1], outcome: 'archived', agentNotified: false });
      }
      const one = path.match(/\/inbox\/items\/(.+)$/);
      if (one) {
        const found = server.items.find((candidate) => candidate.ref === one[1]);
        if (!found) return json(404, { error: 'NOT_FOUND', message: 'Inbox item not found' });
        return json(200, {
          item: found,
          context: { before: [], since: { messages: [], activityCount: 0, truncated: false } },
          conversation: null,
        });
      }
      // The secret request an open secret item reads (`SecretControls`).
      const secret = path.match(/\/secret-requests\/([^/]+)$/);
      if (secret && method === 'GET')
        return json(200, {
          request: {
            id: secret[1],
            projectId: 'p1',
            envKey: 'KEY',
            reason: 'Needed',
            ttlSeconds: null,
            status: 'pending',
            requestingTaskId: 't1',
            requestingChatSessionId: 's1',
            expiresAt: new Date(Date.now() + HOUR).toISOString(),
            createdAt: new Date().toISOString(),
            resolvedAt: null,
            resolvedByName: null,
            secretExpiresAt: null,
          },
          existing: null,
          canResolve: true,
        });
      if (path.startsWith('/api/notifications'))
        return json(200, { notifications: [], unreadCount: 0, nextCursor: null });
      return json(200, {});
    })
  );
}

function renderInbox(path = '/inbox') {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/inbox" element={<InboxPage projectId={null} />} />
          <Route
            path="/projects/:id/inbox"
            element={<InboxPage projectId="p1" projectName="Acme" />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const archivedRefs = (s: Server) =>
  s.calls
    .filter((call) => call.method === 'POST' && call.path.endsWith('/archive'))
    .map((call) => call.path.replace(/^.*\/items\/(.+)\/archive$/, '$1'));

const list = () => screen.getByRole('region', { name: 'Inbox list' });
const rowTitles = () =>
  within(list())
    .queryAllByTestId('inbox-row')
    .map((row) => row.querySelector('[data-inbox-refs]')?.getAttribute('data-inbox-refs'));

async function waitUndoWindow() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS + 100);
  });
}

function openMenu(name: string) {
  fireEvent.click(within(list()).getByRole('button', { name: new RegExp(`^${name}$`) }));
  return screen.getByRole('dialog', { name });
}

let server: Server;

beforeEach(() => {
  mobile.value = false;
  server = { items: [], calls: [], pageSize: 25, inFlight: 0, maxInFlight: 0 };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Two projects, every type, live requests, a paused agent and an item someone else took. */
function mixedInbox(): InboxItem[] {
  return [
    item({
      ref: 'ask:q1',
      kind: 'question',
      agentState: 'waiting',
      blocking: true,
      answerSpec: { type: 'text' },
    }),
    item({ ref: 'ask:r1' }),
    item({ ref: 'ask:r2', projectId: 'p2', projectName: 'Beta' }),
    item({
      ref: 'ask:e1',
      kind: 'error',
      agentState: 'unknown',
      projectId: 'p2',
      projectName: 'Beta',
      createdAt: new Date(Date.now() - 5 * DAY).toISOString(),
      answerSpec: { type: 'actions', actions: [{ id: 'retry', label: 'Retry' }] },
    }),
    item({
      ref: 'secret:s1',
      store: 'secret',
      kind: 'secret',
      agentState: 'waiting',
      blocking: true,
      answerSpec: { type: 'secret', envKey: 'KEY', requestId: 's1' },
    }),
    item({
      ref: 'approval:a1',
      store: 'approval',
      kind: 'approval',
      agentState: 'working',
      answerSpec: {
        type: 'approval',
        action: 'restart_vm_agent',
        targetType: 'node',
        targetId: 'n1',
      },
    }),
    item({ ref: 'ask:t1', kind: 'task', agentState: 'working', canAct: false }),
  ];
}

describe('Inbox batch — the whole list, filtered', () => {
  it('reads every page in big pages, so filters and counts cover items past the first page', async () => {
    server.items = Array.from({ length: INBOX_LIST_PAGE_SIZE + 5 }, (_, i) =>
      item({
        ref: `ask:${i}`,
        projectId: i === INBOX_LIST_PAGE_SIZE + 3 ? 'p2' : 'p1',
        projectName: i === INBOX_LIST_PAGE_SIZE + 3 ? 'Beta' : 'Acme',
      })
    );
    installFetch(server);
    renderInbox();
    await within(list()).findByText(`${INBOX_LIST_PAGE_SIZE + 5} items`);
    const listCalls = server.calls.filter((call) => /\/inbox$/.test(call.path));
    expect(listCalls.map((call) => call.search.get('limit'))).toEqual([
      String(INBOX_LIST_PAGE_SIZE),
      String(INBOX_LIST_PAGE_SIZE),
    ]);
    // The only Beta item lives on the second page.
    fireEvent.click(within(openMenu('Project')).getByRole('checkbox', { name: /Beta/ }));
    await within(list()).findByText(`1 of ${INBOX_LIST_PAGE_SIZE + 5} match`);
    expect(rowTitles()).toEqual([`ask:${INBOX_LIST_PAGE_SIZE + 3}`]);
  });

  it('filters by type, agent state, age and search, and the open item follows the filter', async () => {
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(openMenu('Type')).getByRole('checkbox', { name: /Results/ }));
    await waitFor(() => expect(rowTitles()).toEqual(['ask:r1', 'ask:r2']));
    // The default open item is the first one listed, not the first one in the inbox.
    await within(screen.getByRole('region', { name: 'Inbox item' })).findByRole('heading', {
      name: 'Title ask:r1',
    });
    fireEvent.click(within(list()).getByRole('button', { name: 'Clear filters' }));
    fireEvent.click(
      within(openMenu('Agent')).getByRole('checkbox', { name: /Agent paused on it/ })
    );
    await waitFor(() => expect(rowTitles()).toEqual(['ask:q1', 'secret:s1']));
    fireEvent.click(within(list()).getByRole('button', { name: 'Clear filters' }));
    fireEvent.click(within(openMenu('Age')).getByRole('radio', { name: 'Older than 3 days' }));
    await waitFor(() => expect(rowTitles()).toEqual(['ask:e1']));
    fireEvent.click(within(list()).getByRole('button', { name: 'Clear filters' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the inbox' }), {
      target: { value: 'chat ask:r2' },
    });
    await waitFor(() => expect(rowTitles()).toEqual(['ask:r2']));
  });

  it('a project inbox has no Project filter', async () => {
    server.items = [item({ ref: 'ask:r1' })];
    installFetch(server);
    renderInbox('/projects/p1/inbox');
    await within(list()).findByText('1 item');
    expect(within(list()).queryByRole('button', { name: /^Project/ })).not.toBeInTheDocument();
    expect(within(list()).getByRole('button', { name: /^Type/ })).toBeInTheDocument();
  });
});

describe('Inbox batch — archive many', () => {
  it('Select all, then Archive: one request per archivable item after the Undo window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 7' }));
    const summary = await screen.findByTestId('inbox-selection-summary');
    expect(within(summary).getByRole('heading', { name: '7 selected' })).toBeInTheDocument();
    // Live requests are out by default; the task someone else took is never sent.
    const archive = within(summary).getByRole('button', { name: 'Archive 4' });
    // Archive does not tell a paused agent; the note must not claim it does.
    expect(within(summary).getByTestId('inbox-paused-note')).toHaveTextContent(
      "Archiving doesn't tell it"
    );
    fireEvent.click(archive);
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent('Archived 4 items');
    await waitFor(() => expect(rowTitles()).toEqual(['secret:s1', 'approval:a1', 'ask:t1']));
    expect(archivedRefs(server)).toEqual([]);
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(4));
    expect(new Set(archivedRefs(server))).toEqual(
      new Set(['ask:q1', 'ask:r1', 'ask:r2', 'ask:e1'])
    );
    // Each item goes to its own project's archive route.
    expect(server.calls.find((call) => call.path.endsWith('ask:e1/archive'))?.path).toBe(
      '/api/projects/p2/inbox/items/ask:e1/archive'
    );
  });

  it('opting in includes live requests', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 7' }));
    const summary = await screen.findByTestId('inbox-selection-summary');
    fireEvent.click(
      within(summary).getByRole('checkbox', {
        name: /Also archive 2 permission, secret or approval/,
      })
    );
    fireEvent.click(within(summary).getByRole('button', { name: 'Archive 6' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(6));
    expect(archivedRefs(server)).not.toContain('ask:t1');
    expect(archivedRefs(server)).toEqual(expect.arrayContaining(['secret:s1', 'approval:a1']));
  });

  it('Undo restores the whole batch and sends nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item({ ref: 'ask:r1' }), item({ ref: 'ask:r2' }), item({ ref: 'ask:r3' })];
    installFetch(server);
    renderInbox();
    await within(list()).findByText('3 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 3' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archive 3' }));
    await waitFor(() => expect(rowTitles()).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(rowTitles()).toEqual(['ask:r1', 'ask:r2', 'ask:r3']));
    await waitUndoWindow();
    expect(archivedRefs(server)).toEqual([]);
  });

  it('icon taps and a Shift range pick exactly the rows between', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = ['a', 'b', 'c', 'd', 'e'].map((id) => item({ ref: `ask:${id}` }));
    installFetch(server);
    renderInbox();
    await within(list()).findByText('5 items');
    fireEvent.click(within(list()).getByRole('checkbox', { name: 'Select: Title ask:b' }));
    fireEvent.click(within(list()).getByRole('checkbox', { name: 'Select: Title ask:d' }), {
      shiftKey: true,
    });
    const summary = await screen.findByTestId('inbox-selection-summary');
    fireEvent.click(within(summary).getByRole('button', { name: 'Archive 3' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(3));
    expect(new Set(archivedRefs(server))).toEqual(new Set(['ask:b', 'ask:c', 'ask:d']));
  });

  it('grouped by project, a group’s Archive all archives that project only', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(openMenu('Group')).getByRole('radio', { name: 'Project' }));
    fireEvent.click(await within(list()).findByRole('button', { name: 'Archive all 2 in Beta' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(2));
    expect(new Set(archivedRefs(server))).toEqual(new Set(['ask:r2', 'ask:e1']));
  });

  it('a group’s Archive all shows the summary first when an agent is paused in it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(openMenu('Group')).getByRole('radio', { name: 'Project' }));
    // Acme holds the paused question, the secret, the approval and the task someone else took.
    fireEvent.click(await within(list()).findByRole('button', { name: 'Archive all 5 in Acme' }));
    const summary = await screen.findByTestId('inbox-selection-summary');
    expect(within(summary).getByRole('heading', { name: '5 selected' })).toBeInTheDocument();
    expect(within(summary).getByTestId('inbox-paused-note')).toBeInTheDocument();
    await waitUndoWindow();
    expect(archivedRefs(server)).toEqual([]);
    fireEvent.click(within(summary).getByRole('button', { name: 'Archive 2' }));
    await waitUndoWindow();
    await waitFor(() =>
      expect(new Set(archivedRefs(server))).toEqual(new Set(['ask:q1', 'ask:r1']))
    );
  });

  it('a quick cleanup selects the finished results only', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [
      ...['r1', 'r2', 'r3'].map((id) => item({ ref: `ask:${id}` })),
      item({ ref: 'ask:busy', agentState: 'working' }),
      item({ ref: 'ask:q', kind: 'question', agentState: 'waiting', answerSpec: { type: 'text' } }),
    ];
    installFetch(server);
    renderInbox();
    await within(list()).findByText('5 items');
    fireEvent.click(
      within(list()).getByRole('button', { name: 'Select 3: Results from finished agents' })
    );
    const summary = await screen.findByTestId('inbox-selection-summary');
    fireEvent.click(within(summary).getByRole('button', { name: 'Archive 3' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(3));
    expect(new Set(archivedRefs(server))).toEqual(new Set(['ask:r1', 'ask:r2', 'ask:r3']));
  });

  it(`keeps at most ${INBOX_ARCHIVE_CONCURRENCY} archive requests in flight`, async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release!: () => void;
    server.gate = new Promise((resolve) => {
      release = resolve;
    });
    server.items = Array.from({ length: 12 }, (_, i) => item({ ref: `ask:${i}` }));
    installFetch(server);
    renderInbox();
    await within(list()).findByText('12 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 12' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archive 12' }));
    await waitUndoWindow();
    await waitFor(() => expect(server.inFlight).toBe(INBOX_ARCHIVE_CONCURRENCY));
    release();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(12));
    expect(server.maxInFlight).toBe(INBOX_ARCHIVE_CONCURRENCY);
  });

  it('a pending batch is sent in full, with keepalive, when the page unmounts', async () => {
    server.items = [item({ ref: 'ask:r1' }), item({ ref: 'ask:r2' })];
    installFetch(server);
    const { unmount } = renderInbox();
    await within(list()).findByText('2 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archive 2' }));
    expect(archivedRefs(server)).toEqual([]);
    unmount();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(2));
    const sent = server.calls.filter((call) => call.path.endsWith('/archive'));
    expect(sent.every((call) => call.keepalive)).toBe(true);
  });
});

describe('Inbox batch — limits and failures', () => {
  it(`stops reading at ${INBOX_LIST_MAX_ITEMS} items exactly and says so, with Load more`, async () => {
    expect(INBOX_LIST_MAX_ITEMS).toBe(150);
    expect(INBOX_LIST_MAX_ITEMS % INBOX_LIST_PAGE_SIZE).not.toBe(0);
    const total = INBOX_LIST_MAX_ITEMS + 30;
    server.items = Array.from({ length: total }, (_, i) => item({ ref: `ask:${i}` }));
    installFetch(server);
    renderInbox();
    // The second page overshoots the cap and is trimmed: exactly the cap is shown.
    await within(list()).findByText(
      `${INBOX_LIST_MAX_ITEMS} items · first ${INBOX_LIST_MAX_ITEMS} loaded`,
      {},
      { timeout: 10_000 }
    );
    expect(rowTitles()).toHaveLength(INBOX_LIST_MAX_ITEMS);
    expect(
      within(list()).getByRole('button', { name: `Select all ${INBOX_LIST_MAX_ITEMS}` })
    ).toBeInTheDocument();
    fireEvent.click(within(list()).getByRole('button', { name: 'Load more' }));
    await within(list()).findByText(`${total} items`, {}, { timeout: 10_000 });
    expect(within(list()).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  }, 30_000);

  it('a failed archive comes back with one error; a stale one stays gone; the rest are archived', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = ['a', 'b', 'c', 'd'].map((id) => item({ ref: `ask:${id}` }));
    server.failArchive = { 'ask:b': 500, 'ask:c': 409 };
    installFetch(server);
    renderInbox();
    await within(list()).findByText('4 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 4' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archive 4' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(4));
    // The 500 is back in the list with its error; the 409 (closed elsewhere) is not.
    await waitFor(() => expect(rowTitles()).toEqual(['ask:b']));
    expect(screen.getByTestId('inbox-receipt')).toHaveTextContent(
      'Could not archive “Title ask:b”: Archive failed'
    );
  });

  it('refreshes the inbox once per batch, not once per item', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = Array.from({ length: 12 }, (_, i) => item({ ref: `ask:${i}` }));
    installFetch(server);
    renderInbox();
    await within(list()).findByText('12 items');
    const listReads = () => server.calls.filter((call) => /\/inbox$/.test(call.path)).length;
    const before = listReads();
    fireEvent.click(within(list()).getByRole('button', { name: 'Select all 12' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Archive 12' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(12));
    await waitFor(() => expect(listReads()).toBe(before + 1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(listReads()).toBe(before + 1);
  });

  it(`a closing page sends the first ${INBOX_ARCHIVE_KEEPALIVE_MAX} with keepalive and starts the rest normally`, async () => {
    const total = INBOX_ARCHIVE_KEEPALIVE_MAX + 20;
    server.items = Array.from({ length: total }, (_, i) => item({ ref: `ask:${i}` }));
    installFetch(server);
    renderInbox();
    await within(list()).findByText(`${total} items`, {}, { timeout: 15_000 });
    fireEvent.click(within(list()).getByRole('button', { name: `Select all ${total}` }));
    fireEvent.click(await screen.findByRole('button', { name: `Archive ${total}` }));
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(total));
    const sent = server.calls.filter((call) => call.path.endsWith('/archive'));
    expect(sent.filter((call) => call.keepalive)).toHaveLength(INBOX_ARCHIVE_KEEPALIVE_MAX);
    expect(new Set(archivedRefs(server)).size).toBe(total);
  }, 30_000);
});

describe('Inbox batch — phone', () => {
  it('Select mode, tap rows, Archive from the bar: goes straight through when nothing needs a look', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mobile.value = true;
    server.items = [item({ ref: 'ask:r1' }), item({ ref: 'ask:r2' }), item({ ref: 'ask:r3' })];
    installFetch(server);
    renderInbox();
    await within(list()).findByText('3 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Select' }));
    // In select mode a tap on the row selects it instead of opening it.
    fireEvent.click(within(list()).getByText('Title ask:r1'));
    fireEvent.click(within(list()).getByText('Title ask:r3'));
    const bar = screen.getByTestId('inbox-selection-bar');
    expect(bar).toHaveTextContent('2 selected');
    fireEvent.click(within(bar).getByRole('button', { name: 'Archive 2' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toHaveLength(2));
    expect(new Set(archivedRefs(server))).toEqual(new Set(['ask:r1', 'ask:r3']));
  });

  it('Archive from the bar opens the summary first when an agent is paused on the selection', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mobile.value = true;
    server.items = [
      item({
        ref: 'ask:q1',
        kind: 'question',
        agentState: 'waiting',
        answerSpec: { type: 'text' },
      }),
      item({ ref: 'ask:r1' }),
    ];
    installFetch(server);
    renderInbox();
    await within(list()).findByText('2 items');
    fireEvent.click(within(list()).getByRole('checkbox', { name: 'Select: Title ask:q1' }));
    fireEvent.click(
      within(screen.getByTestId('inbox-selection-bar')).getByRole('button', { name: 'Archive 1' })
    );
    const sheet = await screen.findByRole('dialog', { name: 'Selection' });
    expect(within(sheet).getByTestId('inbox-paused-note')).toBeInTheDocument();
    await waitUndoWindow();
    expect(archivedRefs(server)).toEqual([]);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Archive 1' }));
    await waitUndoWindow();
    await waitFor(() => expect(archivedRefs(server)).toEqual(['ask:q1']));
  });

  it('the filter sheet filters with counts and closes on Show', async () => {
    mobile.value = true;
    server.items = mixedInbox();
    installFetch(server);
    renderInbox();
    await within(list()).findByText('7 items');
    fireEvent.click(within(list()).getByRole('button', { name: 'Filters' }));
    const sheet = screen.getByRole('dialog', { name: 'Filters' });
    fireEvent.click(
      within(within(sheet).getByRole('region', { name: 'Project' })).getByRole('button', {
        name: /Beta/,
      })
    );
    fireEvent.click(within(sheet).getByRole('button', { name: 'Show 2 items' }));
    expect(screen.queryByRole('dialog', { name: 'Filters' })).not.toBeInTheDocument();
    await waitFor(() => expect(rowTitles()).toEqual(['ask:r2', 'ask:e1']));
    expect(within(list()).getByRole('button', { name: 'Remove filter: Beta' })).toBeInTheDocument();
  });
});
