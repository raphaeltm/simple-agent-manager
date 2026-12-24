/**
 * Inbox v2, slice 1: files in agent responses and visible update notes.
 *
 * Driven through the real inbox page, the real conversation thread and the app's
 * `LibraryPreviewProvider`, with the network mocked at `fetch`: a response's file link is a card
 * read with the reader's access, an agent edit leaves a note in the conversation, and an item
 * opens at the first thing the agent did since the reader's last reply.
 */
import type {
  InboxConversation,
  InboxItem,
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
const { formatFileSize } = await import('../../../src/lib/file-utils');

const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

const FILES: Record<string, { filename: string; mimeType: string; sizeBytes: number }> = {
  PDF: { filename: 'inbox-v2-proposal.pdf', mimeType: 'application/pdf', sizeBytes: 2_560_000 },
  PNG: { filename: 'today-failure.png', mimeType: 'image/png', sizeBytes: 412_000 },
};

function inboxItem(links: InboxLink[] = []): InboxItem {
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
    links,
    canAct: true,
    canReply: true,
    untrustedContent: true,
  };
}

const reply = (id: string, content: string, minutes: number) => ({
  id,
  content,
  createdAt: minutesAgo(minutes),
  userId: 'user-1',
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
  entriesTruncated: false,
  nextReplyCursor: null,
  nextResponseCursor: null,
  hasMore: false,
  ...overrides,
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let server: { item: InboxItem; conversation: InboxConversation };
let requests: string[];

function installFetch() {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = decodeURIComponent(url.pathname);
      requests.push(`${method} ${path}`);
      if (/\/inbox\/count$/.test(path)) return json(200, { needsYou: 1, blocking: 0 });
      if (/\/inbox$/.test(path))
        return json(200, { items: [server.item], nextCursor: null, skipped: 0 });
      if (/\/inbox\/items\//.test(path))
        return json(200, {
          item: server.item,
          context: { before: [], since: { messages: [], activityCount: 0, truncated: false } },
          conversation: server.conversation,
        });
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

function renderInbox() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/inbox?item=ask%3Aq&project=p1']}>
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

/** Records which conversation turn the thread scrolled to when the item opened. */
function recordScrolls(run: (scrolled: string[]) => Promise<void>) {
  const scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    const key = this.getAttribute('data-entry-key');
    if (key) scrolled.push(key);
  };
  return run(scrolled).finally(() => {
    Element.prototype.scrollIntoView = original;
  });
}

beforeEach(() => {
  mobile.value = false;
  server = { item: inboxItem(), conversation: conversation() };
  installFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('files in agent responses', () => {
  it('shows a response’s file as a card with the file’s own name and size, and other links as chips', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'Here is the proposal.', 5, [
          { kind: 'file', id: 'PDF', label: 'Proposal' },
          { kind: 'pr', id: 'https://github.com/acme/app/pull/12', label: 'PR 12' },
        ]),
      ],
    });
    renderInbox();
    const turn = (await screen.findByText('Here is the proposal.')).closest(
      '[data-testid="inbox-response"]'
    ) as HTMLElement;
    const card = await within(turn).findByRole('link', { name: 'Open Proposal' });
    // The agent wrote the label; the facts come from the file itself, read as this reader.
    await within(card).findByText('inbox-v2-proposal.pdf');
    expect(within(card).getByText(formatFileSize(2_560_000))).toBeTruthy();
    expect(requests).toContain('GET /api/projects/p1/library/PDF');
    // The pull request stays a chip that names its host.
    const chip = within(turn).getByRole('link', { name: /PR 12/ });
    expect(chip.getAttribute('href')).toBe('https://github.com/acme/app/pull/12');
    expect(within(turn).getAllByTestId('inbox-file-card')).toHaveLength(1);
  });

  it('opens the file over the inbox when its card is clicked', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'Here it is.', 5, [{ kind: 'file', id: 'PDF', label: null }])],
    });
    renderInbox();
    // Without a label the card is named by the file.
    const card = await screen.findByRole('link', { name: 'Open inbox-v2-proposal.pdf' });
    fireEvent.click(card);
    expect(await screen.findByRole('dialog', { name: 'inbox-v2-proposal.pdf' })).toBeTruthy();
    // The inbox is still underneath.
    expect(screen.getByTestId('inbox-conversation')).toBeTruthy();
  });

  it('shows a picture’s thumbnail in its card', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'A screenshot.', 5, [{ kind: 'file', id: 'PNG', label: null }])],
    });
    renderInbox();
    const card = await screen.findByRole('link', { name: 'Open today-failure.png' });
    const picture = await within(card).findByRole('img', { name: 'today-failure.png' });
    expect(picture.getAttribute('src')).toContain('/library/PNG');
  });

  it('says a file is no longer available instead of linking to nothing', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'See the file.', 5, [{ kind: 'file', id: 'GONE', label: 'Old report' }]),
      ],
    });
    renderInbox();
    const gone = await screen.findByTestId('inbox-file-card-unavailable');
    expect(within(gone).getByText('Old report')).toBeTruthy();
    expect(within(gone).getByText('No longer in the library')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Old report/ })).toBeNull();
    // The response itself is still there.
    expect(screen.getByText('See the file.')).toBeTruthy();
  });

  it('shows the files of the ask itself as cards', async () => {
    server.item = inboxItem([
      { kind: 'file', id: 'PDF', label: 'Proposal' },
      { kind: 'idea', id: 'idea-1', label: 'Inbox idea' },
    ]);
    renderInbox();
    const ask = await screen.findByTestId('inbox-ask');
    expect(await within(ask).findByRole('link', { name: 'Open Proposal' })).toBeTruthy();
    expect(within(ask).getByRole('link', { name: /Inbox idea/ })).toBeTruthy();
  });
});

describe('update notes', () => {
  it('shows what the agent changed, its own line and the file it added, with the controls', async () => {
    server.conversation = conversation({
      replies: [reply('m1', 'Can you send the PDF?', 30)],
      updates: [
        update('u1', 10, {
          textChanged: true,
          addedLinks: [{ kind: 'file', id: 'PDF', label: 'Proposal' }],
          note: 'Added the PDF you asked for.',
        }),
      ],
    });
    renderInbox();
    const note = await screen.findByTestId('inbox-update');
    expect(note.textContent).toContain(
      'The agent updated this item. Changed the text. Added 1 file.'
    );
    expect(within(note).getByText('Added the PDF you asked for.')).toBeTruthy();
    expect(await within(note).findByRole('link', { name: 'Open Proposal' })).toBeTruthy();
    // The note is the newest agent turn: the one set of controls sits on it, not in the ask.
    expect(within(note).getByRole('button', { name: 'Looks good' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Looks good' })).toHaveLength(1);
    // It comes after the reply it answers.
    const turns = Array.from(
      screen
        .getByTestId('inbox-conversation')
        .querySelectorAll('[data-testid="inbox-reply"], [data-testid="inbox-update"]')
    ).map((node) => node.getAttribute('data-testid'));
    expect(turns).toEqual(['inbox-reply', 'inbox-update']);
  });

  it('says when only the most recent edits are shown, and nothing when all are', async () => {
    server.conversation = conversation({ updates: [update('u1', 10, { textChanged: true })] });
    const first = renderInbox();
    await screen.findByTestId('inbox-update');
    expect(screen.queryByTestId('inbox-updates-truncated')).toBeNull();
    first.unmount();

    server.conversation = conversation({
      updates: [update('u1', 10, { textChanged: true })],
      entriesTruncated: true,
    });
    renderInbox();
    expect(await screen.findByTestId('inbox-updates-truncated')).toBeTruthy();
  });

  it('announces an update that arrives while the item is open', async () => {
    server.conversation = conversation({ responses: [response('c1', 'First response', 20)] });
    const { client } = renderInbox();
    await screen.findByText('First response');
    expect(
      screen.queryByText('The agent updated this item.', { selector: 'p.sr-only' })
    ).toBeNull();
    server.conversation = conversation({
      responses: [response('c1', 'First response', 20)],
      updates: [update('u1', 1, { titleChanged: true })],
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    await screen.findByTestId('inbox-update');
    await waitFor(() =>
      expect(
        screen.getByText('The agent updated this item.', { selector: 'p.sr-only' })
      ).toBeTruthy()
    );
  });
});

describe('where an item opens', () => {
  it('opens at the first thing the agent did since the reader’s last reply', () =>
    recordScrolls(async (scrolled) => {
      server.conversation = conversation({
        replies: [reply('m1', 'Can you send the PDF?', 30)],
        responses: [
          response('c0', 'An earlier response', 60),
          response('c1', 'Here is the PDF.', 20),
          response('c2', 'And one more thing.', 5),
        ],
        updates: [update('u1', 10, { textChanged: true })],
      });
      renderInbox();
      await screen.findByText('And one more thing.');
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
    }));

  it('opens at the reader’s reply while the agent has done nothing since', () =>
    recordScrolls(async (scrolled) => {
      server.conversation = conversation({
        replies: [reply('m1', 'Can you send the PDF?', 5)],
        responses: [response('c0', 'An earlier response', 60)],
      });
      renderInbox();
      await screen.findByText('Can you send the PDF?');
      await waitFor(() => expect(scrolled).toEqual(['reply:m1']));
    }));

  it('opens at the newest agent turn when nobody has replied', () =>
    recordScrolls(async (scrolled) => {
      server.conversation = conversation({
        responses: [response('c1', 'First response', 20)],
        updates: [update('u1', 5, { textChanged: true })],
      });
      renderInbox();
      await screen.findByTestId('inbox-update');
      await waitFor(() => expect(scrolled).toEqual(['update:u1']));
    }));
});
