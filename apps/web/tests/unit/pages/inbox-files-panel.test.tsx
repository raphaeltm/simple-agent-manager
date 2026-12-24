/**
 * Inbox v2, slice 2: an item's files always in reach.
 *
 * Driven through the real inbox page, the real item pane and conversation thread and the app's
 * `LibraryPreviewProvider`, with the network mocked at `fetch`: the paperclip counts the item's
 * files, its list opens them and shows the message each came from (reading more of the
 * conversation when that message is not on the page yet), a line marks what is new since the
 * reader's reply, and the conversation says when the item is with the agent.
 */
import type {
  InboxConversation,
  InboxItem,
  InboxItemFile,
  InboxItemUpdateNote,
  InboxLink,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/hooks/useIsMobile', () => ({ useIsMobile: () => mobile.value }));
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

const { InboxPage } = await import('../../../src/pages/inbox/InboxPage');
await import('../../../src/components/library/LibraryFilePreview');
const { LibraryPreviewProvider } =
  await import('../../../src/components/library/LibraryPreviewProvider');

const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

const FILES: Record<string, { filename: string; mimeType: string; sizeBytes: number }> = {
  PDF: { filename: 'inbox-v2-proposal.pdf', mimeType: 'application/pdf', sizeBytes: 2_560_000 },
  PNG: { filename: 'today-failure.png', mimeType: 'image/png', sizeBytes: 412_000 },
  MP4: { filename: 'walkthrough.mp4', mimeType: 'video/mp4', sizeBytes: 9_000_000 },
};
const link = (id: string, label: string | null): InboxLink => ({ kind: 'file', id, label });

function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    store: 'ask',
    kind: 'review',
    projectId: 'p1',
    projectName: 'Acme',
    sessionId: 's1',
    topic: 'Inbox review',
    taskId: 't1',
    stackKey: 'ask:q',
    ref: 'ask:q',
    title: 'Review the inbox proposal',
    body: 'The proposal is ready.',
    blocking: false,
    agentState: 'waiting',
    status: 'open',
    createdAt: new Date(minutesAgo(120)).toISOString(),
    expiresAt: null,
    dueAt: null,
    answerSpec: { type: 'options', options: ['Looks good', 'Needs changes'], allowText: false },
    links: [],
    canAct: true,
    canReply: true,
    untrustedContent: true,
    ...overrides,
  };
}

const reply = (id: string, content: string, minutes: number, userId = 'user-1') => ({
  id,
  content,
  createdAt: minutesAgo(minutes),
  userId,
  attachments: [],
});
const response = (id: string, body: string, minutes: number, links: InboxLink[] = []) => ({
  id,
  itemId: 'q',
  author: { kind: 'agent' as const, id: 'agent', name: 'Agent' },
  body,
  status: 'open' as const,
  createdAt: minutesAgo(minutes),
  updatedAt: minutesAgo(minutes),
  replies: [],
  links,
});
const update = (
  id: string,
  minutes: number,
  overrides: Partial<InboxItemUpdateNote> = {}
): InboxItemUpdateNote => ({
  id,
  createdAt: minutesAgo(minutes),
  titleChanged: false,
  textChanged: false,
  addedLinks: [],
  removedLinkCount: 0,
  note: null,
  ...overrides,
});
const conversation = (overrides: Partial<InboxConversation> = {}): InboxConversation => ({
  replies: [],
  responses: [],
  updates: [],
  nextUpdateCursor: null,
  nextReplyCursor: null,
  nextResponseCursor: null,
  hasMore: false,
  ...overrides,
});
const latestReply = (minutes: number, userId = 'user-1') => ({
  userId,
  name: 'Me',
  messageId: 'm1',
  repliedAt: new Date(minutesAgo(minutes)).toISOString(),
  deliveryState: null,
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let server: {
  item: InboxItem;
  /** Null: the reader sees the item without its conversation. */
  conversation: InboxConversation | null;
  files?: InboxItemFile[];
  /** Continuation cursors whose read fails. */
  failing?: Set<string>;
  /** The item read fails. */
  detailFails?: boolean;
  /** More items in the list, each with a conversation that has older pages. */
  others?: InboxItem[];
  /** Held open until the test lets go: the item read has not arrived. */
  detailGate?: Promise<void>;
  /** Continuation pages by cursor; a promise holds the read open until the test lets go. */
  pages?: Record<string, InboxConversation | Promise<InboxConversation>>;
};
let requests: string[];

function installFetch() {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = decodeURIComponent(url.pathname);
      requests.push(`${method} ${path}${url.search}`);
      if (/\/inbox\/count$/.test(path)) return json(200, { needsYou: 1, blocking: 0 });
      if (/\/inbox$/.test(path))
        return json(200, {
          items: [server.item, ...(server.others ?? [])],
          nextCursor: null,
          skipped: 0,
        });
      const cursor = url.searchParams.get('responseCursor') ?? url.searchParams.get('updateCursor');
      // A continuation carries no files: the list comes once, with the first read.
      if (/\/inbox\/items\//.test(path) && cursor && server.failing?.has(cursor))
        return json(500, { error: 'INTERNAL', message: 'Could not read' });
      if (/\/inbox\/items\//.test(path) && cursor)
        return json(200, {
          item: server.item,
          context: null,
          conversation: (await server.pages?.[cursor]) ?? null,
        });
      const other = server.others?.find((item) => path.endsWith(`/inbox/items/${item.ref}`));
      if (other)
        return json(200, {
          item: other,
          context: { before: [], since: { messages: [], activityCount: 0, truncated: false } },
          conversation: conversation({ nextUpdateCursor: 'other-older', hasMore: true }),
        });
      if (/\/inbox\/items\//.test(path)) {
        await server.detailGate;
        if (server.detailFails) return json(500, { error: 'INTERNAL', message: 'Could not read' });
        // As the server sends it: the item carries the count of the files listed beside it.
        return json(200, {
          item: server.files ? { ...server.item, fileCount: server.files.length } : server.item,
          context: server.conversation
            ? { before: [], since: { messages: [], activityCount: 0, truncated: false } }
            : null,
          conversation: server.conversation,
          ...(server.files ? { files: server.files } : {}),
        });
      }
      const file = /^\/api\/projects\/p1\/library\/([A-Z0-9]+)$/.exec(path)?.[1];
      if (file && FILES[file])
        return json(200, {
          file: {
            id: file,
            projectId: 'p1',
            directory: '/',
            description: null,
            uploadedBy: 'user-1',
            uploadSource: 'agent',
            uploadSessionId: null,
            uploadTaskId: null,
            replacedAt: null,
            replacedBy: null,
            status: 'ready',
            extractedTextPreview: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            ...FILES[file],
          },
          tags: [],
        });
      if (path.startsWith('/api/notifications'))
        return json(200, { notifications: [], unreadCount: 0, nextCursor: null });
      return json(404, { error: 'NOT_FOUND', message: 'Not found' });
    })
  );
}

function Layout() {
  return (
    <LibraryPreviewProvider>
      <Outlet />
    </LibraryPreviewProvider>
  );
}

function renderInbox(open = true) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[open ? '/inbox?item=ask%3Aq&project=p1' : '/inbox']}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/inbox" element={<InboxPage projectId={null} />} />
            <Route path="/projects/:id/library" element={<h1>Library page</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, client };
}

/** Records what the page scrolled to: a turn's key, or the test id of anything else. */
function recordScrolls(run: (scrolled: string[]) => Promise<void>) {
  const scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(
      this.getAttribute('data-entry-key') ?? this.getAttribute('data-testid') ?? this.tagName
    );
  };
  return run(scrolled).finally(() => {
    Element.prototype.scrollIntoView = original;
  });
}

/** Three files: one on the request, one added by an edit, one in a response (the newest). */
function threeFiles() {
  server.item = inboxItem({
    links: [link('PDF', 'Proposal'), link('PNG', 'Screenshot')],
    fileCount: 3,
  });
  server.conversation = conversation({
    responses: [
      response('c0', 'An earlier response.', 80),
      response('c1', 'Here is the walkthrough.', 5, [link('MP4', 'Walkthrough')]),
    ],
    updates: [update('u1', 30, { addedLinks: [link('PNG', 'Screenshot')] })],
  });
  server.files = [
    {
      link: link('MP4', 'Walkthrough'),
      addedAt: minutesAgo(5),
      source: { kind: 'response', threadId: 'c1' },
    },
    {
      link: link('PNG', 'Screenshot'),
      addedAt: minutesAgo(30),
      source: { kind: 'update', noteId: 'u1' },
    },
    { link: link('PDF', 'Proposal'), addedAt: minutesAgo(120), source: { kind: 'ask' } },
  ];
}

const filesButton = () => screen.findByTestId('inbox-files-button');
async function openFiles() {
  const button = await filesButton();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  // A click focuses the button in a browser; jsdom leaves focus where it was.
  button.focus();
  fireEvent.click(button);
  return screen.findByTestId('inbox-files-panel');
}

beforeEach(() => {
  mobile.value = false;
  server = { item: inboxItem(), conversation: conversation() };
  installFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the paperclip in an item’s top bar', () => {
  it('shows the row’s count while the item is read, then opens the list of its files', async () => {
    threeFiles();
    let arrive!: () => void;
    server.detailGate = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    renderInbox();
    const button = (await filesButton()) as HTMLButtonElement;
    // The list row already knows how many: the count does not wait for the item read.
    expect(button.getAttribute('aria-label')).toBe('Files in this item, 3');
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(screen.queryByTestId('inbox-files-panel')).toBeNull();

    await act(async () => arrive());
    const panel = await openFiles();
    expect(within(panel).getByTestId('inbox-files-count').textContent).toBe('3');
    // Newest first, each with where it is and when it was added.
    const rows = within(panel).getAllByTestId('inbox-files-row');
    expect(rows.map((row) => within(row).getByRole('link').getAttribute('aria-label'))).toEqual([
      'Open Walkthrough',
      'Open Screenshot',
      'Open Proposal',
    ]);
    expect(rows[0]?.textContent).toMatch(/In a response · [56]m ago/);
    expect(rows[1]?.textContent).toMatch(/Added in an update · 3[01]m ago/);
    expect(rows[2]?.textContent).toMatch(/On the request · 2h( 1m)? ago/);
    expect(within(panel).queryByTestId('inbox-files-truncated')).toBeNull();
    // One list read: opening the files asked the server for nothing about the item again.
    expect(requests.filter((r) => r.includes('/inbox/items/'))).toHaveLength(1);
  });

  it('closes on Escape and gives focus back to the paperclip', async () => {
    threeFiles();
    renderInbox();
    const panel = await openFiles();
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-label')).toBe('Files in this item');
    const button = await filesButton();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('inbox-files-panel')).toBeNull());
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('is not there for an item without files, while the rest of its top bar is', async () => {
    renderInbox();
    await screen.findByTestId('inbox-conversation');
    expect(await screen.findByRole('button', { name: 'Open chat' })).toBeTruthy();
    expect(screen.queryByTestId('inbox-files-button')).toBeNull();
  });

  it('says when the item has more files than the list holds', async () => {
    threeFiles();
    server.item = { ...server.item, fileCount: 3, filesTruncated: true };
    renderInbox();
    const panel = await openFiles();
    expect((await filesButton()).getAttribute('aria-label')).toBe('Files in this item, 3+');
    expect(within(panel).getByTestId('inbox-files-count').textContent).toBe('3+');
    expect(within(panel).getByTestId('inbox-files-truncated').textContent).toBe(
      'Older files are not listed here. They are in the conversation.'
    );
  });

  it('is there with "0+" when no file was counted but older ones were left out', async () => {
    server.item = inboxItem({ fileCount: 0, filesTruncated: true });
    server.files = [];
    renderInbox();
    const panel = await openFiles();
    expect((await filesButton()).getAttribute('aria-label')).toBe('Files in this item, 0+');
    expect(within(panel).queryAllByTestId('inbox-files-row')).toEqual([]);
    expect(within(panel).getByTestId('inbox-files-truncated')).toBeTruthy();
  });

  it('follows the item read when it disagrees with the count the list row had', async () => {
    // The row knew of none; the read lists two.
    threeFiles();
    server.item = { ...server.item, fileCount: 0 };
    server.files = server.files?.slice(0, 2);
    const first = renderInbox();
    await waitFor(async () =>
      expect((await filesButton()).getAttribute('aria-label')).toBe('Files in this item, 2')
    );
    first.unmount();

    // The row said three; by the time the item is read it has none.
    server.item = inboxItem({ fileCount: 3 });
    server.files = [];
    let arrive!: () => void;
    server.detailGate = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    renderInbox();
    expect((await filesButton()).getAttribute('aria-label')).toBe('Files in this item, 3');
    await act(async () => arrive());
    await waitFor(() => expect(screen.queryByTestId('inbox-files-button')).toBeNull());
    // The rest of the top bar is still there.
    expect(screen.getByRole('button', { name: 'Open chat' })).toBeTruthy();
  });

  it('stays closed with the row’s count when the item cannot be read', async () => {
    threeFiles();
    server.detailFails = true;
    renderInbox();
    const button = (await filesButton()) as HTMLButtonElement;
    await waitFor(() => expect(requests.some((r) => r.includes('/inbox/items/'))).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(button.getAttribute('aria-label')).toBe('Files in this item, 3');
    expect(button.disabled).toBe(true);
  });

  it('lists a long item a page at a time, reading only the files it shows', async () => {
    const many = Array.from({ length: 35 }, (_, index) => `M${String(index).padStart(2, '0')}`);
    server.item = inboxItem({ fileCount: 35 });
    server.files = many.map((id, index) => ({
      link: link(id, `File ${index}`),
      addedAt: minutesAgo(index + 1),
      source: { kind: 'ask' as const },
    }));
    renderInbox();
    const panel = await openFiles();
    expect(within(panel).getByTestId('inbox-files-count').textContent).toBe('35');
    expect(within(panel).getAllByTestId('inbox-files-row')).toHaveLength(30);
    const read = () => new Set(requests.filter((r) => /\/library\/M\d\d$/.test(r))).size;
    await waitFor(() => expect(read()).toBe(30));
    fireEvent.click(within(panel).getByRole('button', { name: 'Show more files (5)' }));
    expect(within(panel).getAllByTestId('inbox-files-row')).toHaveLength(35);
    expect(within(panel).queryByTestId('inbox-files-more')).toBeNull();
    await waitFor(() => expect(read()).toBe(35));
  });

  it('names a file the agent gave no label by its filename, on the card and on its arrow', async () => {
    server.item = inboxItem({ links: [link('PDF', null), link('PNG', null)], fileCount: 2 });
    server.files = [
      // When it was added is not known (the item has older edits than were read): no age.
      { link: link('PDF', null), addedAt: null, source: { kind: 'ask' } },
      { link: link('PNG', null), addedAt: minutesAgo(120), source: { kind: 'ask' } },
    ];
    renderInbox();
    const panel = await openFiles();
    expect(
      await within(panel).findByRole('button', {
        name: 'Show inbox-v2-proposal.pdf in the conversation',
      })
    ).toBeTruthy();
    expect(
      within(panel).getByRole('button', { name: 'Show today-failure.png in the conversation' })
    ).toBeTruthy();
    const rows = within(panel).getAllByTestId('inbox-files-row');
    expect(rows[0]?.textContent).toMatch(/On the request$/);
    expect(rows[1]?.textContent).toMatch(/On the request · 2h( 1m)? ago$/);
    // The caption is part of what the card's link is described by.
    const card = within(rows[1]!).getByRole('link');
    const described = (card.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(described.some((text) => /On the request/.test(text))).toBe(true);
  });

  it('keeps where a file was for one that is no longer in the Library', async () => {
    server.item = inboxItem({ fileCount: 1 });
    server.conversation = conversation({
      responses: [response('c1', 'Here it is.', 5, [link('GONE', 'Old report')])],
    });
    server.files = [
      {
        link: link('GONE', 'Old report'),
        addedAt: minutesAgo(5),
        source: { kind: 'response', threadId: 'c1' },
      },
    ];
    renderInbox();
    const panel = await openFiles();
    const row = within(panel).getByTestId('inbox-files-row');
    await waitFor(() => expect(row.textContent).toContain('No longer in the library'));
    expect(row.textContent).toMatch(/In a response · [56]m ago/);
    // Its message is still there to go to.
    expect(
      within(row).getByRole('button', { name: 'Show Old report in the conversation' })
    ).toBeTruthy();
  });

  it('opens a file’s preview from the list, with the list out of the way', async () => {
    threeFiles();
    renderInbox();
    const panel = await openFiles();
    fireEvent.click(within(panel).getByRole('link', { name: 'Open Walkthrough' }));
    await waitFor(() => expect(screen.queryByTestId('inbox-files-panel')).toBeNull());
    const preview = await screen.findByRole('dialog');
    expect(preview.getAttribute('data-testid')).not.toBe('inbox-files-panel');
    await within(preview).findAllByText(/walkthrough\.mp4/);
    // Closing the preview leaves the reader in the conversation, not back in the list.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('Here is the walkthrough.')).toBeTruthy();
    expect(screen.queryByTestId('inbox-files-panel')).toBeNull();
  });
});

const jumpStatus = () => screen.getByTestId('inbox-jump-status').textContent;

/**
 * An item with many response pages, as the server pages them: the item read brings the first,
 * each later page one more response (`c1`, `c2`, …). The conversation reads ten of those on its
 * own (`VITE_INBOX_RESPONSE_AUTO_PAGES`); the file is in the response `fileThread`.
 */
function manyResponsePages(total: number, fileThread: string) {
  server.item = inboxItem({ fileCount: 1 });
  server.conversation = conversation({
    responses: [response('c0', 'The first response.', 500)],
    nextResponseCursor: 1,
    hasMore: true,
  });
  server.files = [
    {
      link: link('PNG', 'Screenshot'),
      addedAt: minutesAgo(3),
      source: { kind: 'response', threadId: fileThread },
    },
  ];
  const pages: Record<string, InboxConversation> = {};
  for (let index = 1; index <= total; index += 1)
    pages[String(index)] = conversation({
      responses: [
        response(
          `c${index}`,
          `Response ${index}.`,
          500 - index,
          `c${index}` === fileThread ? [link('PNG', 'Screenshot')] : []
        ),
      ],
      nextResponseCursor: index < total ? index + 1 : null,
      hasMore: index < total,
    });
  server.pages = pages;
}
const responseReads = () => requests.filter((r) => r.includes('responseCursor=')).length;

describe('showing the message a file came from', () => {
  it('goes to the response, marks it, moves focus to it and says so', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      renderInbox();
      const panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Walkthrough in the conversation' })
      );
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
      expect(screen.queryByTestId('inbox-files-panel')).toBeNull();
      const turn = (await screen.findByText('Here is the walkthrough.')).closest(
        '[data-entry-key="response:c1"]'
      ) as HTMLElement;
      await waitFor(() => expect(turn.hasAttribute('data-jump-highlight')).toBe(true));
      // Only that turn.
      expect(document.querySelectorAll('[data-jump-highlight]')).toHaveLength(1);
      // The next Tab continues from the message, not from the paperclip.
      expect(document.activeElement).toBe(turn);
      await waitFor(() => expect(jumpStatus()).toBe('Showing the message with Walkthrough.'));
    }));

  it('goes to the edit that added a file, and to the request for a file that came with it', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      renderInbox();
      let panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      await waitFor(() => expect(scrolled).toEqual(['update:u1']));

      panel = await openFiles();
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Proposal in the conversation' })
      );
      await waitFor(() => expect(scrolled).toEqual(['update:u1', 'inbox-ask']));
      await waitFor(() => expect(jumpStatus()).toBe('Showing the request.'));
      const ask = screen.getByTestId('inbox-ask');
      await waitFor(() => expect(ask.hasAttribute('data-jump-highlight')).toBe(true));
      expect(document.activeElement).toBe(ask);
    }));

  it('asks for the same message twice: goes there and says so both times', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      renderInbox();
      await openFiles();
      fireEvent.keyDown(document, { key: 'Escape' });
      // Opening the item scrolled to its newest turn once already.
      scrolled.length = 0;
      for (const expected of [1, 2]) {
        const panel = await openFiles();
        fireEvent.click(
          within(panel).getByRole('button', { name: 'Show Walkthrough in the conversation' })
        );
        await waitFor(() =>
          expect(scrolled.filter((key) => key === 'response:c1')).toHaveLength(expected)
        );
        // Emptied first, so a screen reader reads the same line again.
        expect(jumpStatus()).toBe('');
        await waitFor(() => expect(jumpStatus()).toBe('Showing the message with Walkthrough.'));
      }
    }));

  it('belongs to its item: stepping to the next item looks for nothing there', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      server.others = [
        inboxItem({ ref: 'ask:next', stackKey: 'ask:next', title: 'The next item' }),
      ];
      renderInbox();
      const panel = await openFiles();
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Walkthrough in the conversation' })
      );
      await waitFor(() => expect(scrolled).toContain('response:c1'));
      fireEvent.click(screen.getByRole('button', { name: 'Next item' }));
      await screen.findByRole('heading', { name: /The next item/ });
      await screen.findByRole('button', { name: 'Show more of the conversation' });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      // The next item has no such message: nothing is read for it and nothing is announced.
      expect(requests.filter((r) => r.includes('updateCursor='))).toEqual([]);
      expect(jumpStatus()).toBe('');
      expect(scrolled).not.toContain('inbox-show-more');
    }));

  it('is forgotten once the reader steps away: coming back opens the item as usual', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      server.others = [
        inboxItem({ ref: 'ask:next', stackKey: 'ask:next', title: 'The next item' }),
      ];
      renderInbox();
      // To the request: not where the item opens (that is its newest response).
      const panel = await openFiles();
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Proposal in the conversation' })
      );
      await waitFor(() => expect(scrolled).toContain('inbox-ask'));
      await waitFor(() => expect(jumpStatus()).toBe('Showing the request.'));
      fireEvent.click(screen.getByRole('button', { name: 'Next item' }));
      await screen.findByRole('heading', { name: /The next item/ });
      scrolled.length = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Previous item' }));
      await screen.findByText('Here is the walkthrough.');
      // It opens where it opens (the newest response); the old request is not replayed.
      await waitFor(() => expect(scrolled).toContain('response:c1'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(scrolled).not.toContain('inbox-ask');
      expect(jumpStatus()).toBe('');
      expect(document.querySelectorAll('[data-jump-highlight]')).toHaveLength(0);
    }));

  it('reads further pages of the conversation for a response that is not on the page yet', () =>
    recordScrolls(async (scrolled) => {
      // Fourteen pages: ten are read on opening, the file's response is on the twelfth.
      manyResponsePages(14, 'c12');
      let release!: (page: InboxConversation) => void;
      const twelfth = (server.pages as Record<string, InboxConversation>)['12']!;
      (server.pages as Record<string, unknown>)['12'] = new Promise<InboxConversation>(
        (resolve) => {
          release = resolve;
        }
      );
      renderInbox();
      await screen.findByText('Response 10.');
      expect(responseReads()).toBe(10);
      const panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      // The jump itself asks for the next pages: the eleventh, then the twelfth.
      await waitFor(() => expect(requests.some((r) => r.includes('responseCursor=12'))).toBe(true));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      // Nothing is scrolled to, marked or said while the page is being read.
      expect(scrolled).toEqual([]);
      expect(jumpStatus()).toBe('');
      await act(async () => release(twelfth));
      await waitFor(() => expect(scrolled).toEqual(['response:c12']));
      await waitFor(() => expect(jumpStatus()).toBe('Showing the message with Screenshot.'));
      // It stopped at the page that had the message.
      expect(responseReads()).toBe(12);
    }));

  it('stops at "Show more" when the message is further back than it reads on its own', () =>
    recordScrolls(async (scrolled) => {
      // Forty pages and the file's response on none of the first twenty.
      manyResponsePages(40, 'c35');
      renderInbox();
      await screen.findByText('Response 10.');
      const panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      await waitFor(() => expect(scrolled).toEqual(['inbox-show-more']));
      await waitFor(() =>
        expect(jumpStatus()).toBe(
          'The message with Screenshot is further back. Show more of the conversation to reach it.'
        )
      );
      // Bounded: ten pages on opening and ten for the jump, of forty.
      expect(responseReads()).toBe(20);
      expect(document.querySelectorAll('[data-jump-highlight]')).toHaveLength(0);
      // Focus is on the control that goes on by hand.
      const more = screen.getByRole('button', { name: 'Show more of the conversation' });
      expect(document.activeElement).toBe(more);
    }));

  it('says so, once, when the page it needs cannot be read', () =>
    recordScrolls(async (scrolled) => {
      manyResponsePages(14, 'c12');
      server.failing = new Set(['11']);
      renderInbox();
      await screen.findByText('Response 10.');
      const panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      await waitFor(() =>
        expect(jumpStatus()).toBe(
          'Could not load more of the conversation to reach the message with Screenshot.'
        )
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      // One attempt at the page that fails: no retries in a row, and nothing read past it.
      expect(requests.filter((r) => r.includes('responseCursor=11'))).toHaveLength(1);
      expect(responseReads()).toBe(11);
      expect(scrolled).toEqual(['inbox-show-more']);
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Could not load more. Try again' })
      );
    }));

  it('says so at once when the conversation already failed to load its next page', () =>
    recordScrolls(async (scrolled) => {
      // The first automatic page fails before the reader asks for anything.
      manyResponsePages(14, 'c12');
      server.failing = new Set(['1']);
      renderInbox();
      await screen.findByRole('button', { name: 'Could not load more. Try again' });
      const before = responseReads();
      const panel = await openFiles();
      scrolled.length = 0;
      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      await waitFor(() =>
        expect(jumpStatus()).toBe(
          'Could not load more of the conversation to reach the message with Screenshot.'
        )
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      // The jump asked for nothing more.
      expect(responseReads()).toBe(before);
    }));
});

describe('a reader who sees the item without its conversation', () => {
  it('is shown the request for a file an update put there, and no arrow for a response’s file', () =>
    recordScrolls(async (scrolled) => {
      threeFiles();
      server.conversation = null;
      renderInbox();
      const panel = await openFiles();
      const rows = within(panel).getAllByTestId('inbox-files-row');
      expect(rows).toHaveLength(3);
      // The response is not on their page: its file can be opened, and there is nowhere to go.
      expect(within(rows[0]!).getByRole('link', { name: 'Open Walkthrough' })).toBeTruthy();
      expect(within(rows[0]!).queryByRole('button')).toBeNull();
      // The update's note is not on their page either, but the file it added is on the request.
      scrolled.length = 0;
      fireEvent.click(
        within(rows[1]!).getByRole('button', { name: 'Show Screenshot in the conversation' })
      );
      await waitFor(() => expect(scrolled).toEqual(['inbox-ask']));
      await waitFor(() => expect(jumpStatus()).toBe('Showing the request.'));
      expect(document.activeElement).toBe(screen.getByTestId('inbox-ask'));
      expect(requests.filter((r) => /Cursor=/.test(r))).toEqual([]);
    }));
});

describe('new since your reply', () => {
  it('puts the line above the first thing the agent did after the reader’s reply', async () => {
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 30)],
      responses: [
        response('c0', 'An earlier response.', 60),
        response('c1', 'Here is the PDF.', 20),
        response('c2', 'And one more thing.', 5),
      ],
    });
    renderInbox();
    await screen.findByText('And one more thing.');
    const line = await screen.findByTestId('inbox-new-since');
    expect(line.textContent).toContain('New since your reply');
    expect(screen.getAllByTestId('inbox-new-since')).toHaveLength(1);
    const order = Array.from(
      screen
        .getByTestId('inbox-conversation')
        .querySelectorAll('[data-entry-key], [data-testid="inbox-new-since"]')
    ).map((node) => node.getAttribute('data-entry-key') ?? 'line');
    expect(order).toEqual(['response:c0', 'reply:m1', 'line', 'response:c1', 'response:c2']);
  });

  it('has no line when the agent has done nothing since, or the reader never replied', async () => {
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 5)],
      responses: [response('c0', 'An earlier response.', 60)],
    });
    const first = renderInbox();
    await screen.findByText('Can you send the PDF?');
    expect(screen.queryByTestId('inbox-new-since')).toBeNull();
    first.unmount();

    // A teammate replied and the agent responded: new, but not since this reader's reply.
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 30, 'user-2')],
      responses: [response('c1', 'Here is the PDF.', 20)],
    });
    renderInbox();
    await screen.findByText('Here is the PDF.');
    expect(screen.queryByTestId('inbox-new-since')).toBeNull();
  });

  it('keeps a picked answer when the line appears above the turn that holds the controls', async () => {
    server.item = inboxItem({
      kind: 'question',
      answerSpec: {
        type: 'options',
        options: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        allowText: false,
      },
    });
    server.conversation = conversation({ responses: [response('c1', 'Which day?', 40)] });
    const { client } = renderInbox();
    const turn = (await screen.findByText('Which day?')).closest(
      '[data-entry-key="response:c1"]'
    ) as HTMLElement;
    const thursday = (await within(turn).findByRole('radio', { name: 'Thu' })) as HTMLInputElement;
    fireEvent.click(thursday);
    expect(thursday.checked).toBe(true);
    // The reader's own reply shows up before that turn (sent from the chat): the line appears.
    server.conversation = conversation({
      replies: [reply('m1', 'Before you answer…', 50)],
      responses: [response('c1', 'Which day?', 40)],
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await screen.findByTestId('inbox-new-since');
    const after = screen.getByRole('radio', { name: 'Thu' }) as HTMLInputElement;
    expect(after).toBe(thursday);
    expect(after.checked).toBe(true);
    expect(screen.getAllByTestId('inbox-answer-controls')).toHaveLength(1);
  });
});

describe('the conversation says where the item is', () => {
  it('ends with "With the agent" after a reply the agent has not answered', async () => {
    server.item = inboxItem({ latestReply: latestReply(5), withAgent: true });
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 5)],
      responses: [response('c0', 'An earlier response.', 60)],
    });
    renderInbox();
    await screen.findByText('Can you send the PDF?');
    const status = await screen.findByTestId('inbox-thread-status');
    // It responded before, so "has not responded yet" alone would read as false.
    expect(status.textContent).toBe(
      'With the agent. It has not responded to the latest reply yet.'
    );
    expect(status.getAttribute('data-tone')).toBe('working');
    // The last thing in the conversation.
    expect(screen.getByTestId('inbox-conversation').lastElementChild).toBe(status);
  });

  it('says the agent has not responded yet when it never has', async () => {
    server.item = inboxItem({ latestReply: latestReply(5), withAgent: true });
    server.conversation = conversation({ replies: [reply('m1', 'Can you send the PDF?', 5)] });
    renderInbox();
    await screen.findByText('Can you send the PDF?');
    expect((await screen.findByTestId('inbox-thread-status')).textContent).toBe(
      'With the agent. It has not responded yet.'
    );
  });

  it('marks a reply that may not have reached the agent as something to look into', async () => {
    server.item = inboxItem({
      latestReply: { ...latestReply(5), deliveryState: 'failed' },
      withAgent: true,
    });
    server.conversation = conversation({ replies: [reply('m1', 'Can you send the PDF?', 5)] });
    renderInbox();
    const status = await screen.findByTestId('inbox-thread-status');
    expect(status.textContent).toBe(
      'Reply delivery not confirmed. Open the chat to check before resending.'
    );
    expect(status.getAttribute('data-tone')).toBe('problem');
  });

  it('says nothing once the agent has responded and the item is back', async () => {
    server.item = inboxItem({ latestReply: latestReply(30), withAgent: false });
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 30)],
      responses: [response('c1', 'Here is the PDF.', 20)],
    });
    renderInbox();
    await screen.findByText('Here is the PDF.');
    expect(screen.queryByTestId('inbox-thread-status')).toBeNull();
  });
});

describe('the list row', () => {
  it('counts the item’s files, and says nothing for an item without any', async () => {
    server.item = inboxItem({ fileCount: 3 });
    const first = renderInbox(false);
    const row = await screen.findByTestId('inbox-row');
    expect(row.textContent).toContain('3 files');
    first.unmount();

    server.item = inboxItem({ fileCount: 1 });
    const second = renderInbox(false);
    expect((await screen.findByTestId('inbox-row')).textContent).toMatch(/1 file(?!s)/);
    second.unmount();

    server.item = inboxItem({ fileCount: 100, filesTruncated: true });
    const third = renderInbox(false);
    expect((await screen.findByTestId('inbox-row')).textContent).toContain('100+ files');
    third.unmount();

    // None counted, but older files were left out: the row still says so.
    server.item = inboxItem({ fileCount: 0, filesTruncated: true });
    const fourth = renderInbox(false);
    expect((await screen.findByTestId('inbox-row')).textContent).toContain('0+ files');
    fourth.unmount();

    server.item = inboxItem();
    renderInbox(false);
    const bare = await screen.findByTestId('inbox-row');
    expect(bare.textContent).toContain('Review the inbox proposal');
    expect(bare.textContent).not.toMatch(/\bfiles?\b/);
  });
});
