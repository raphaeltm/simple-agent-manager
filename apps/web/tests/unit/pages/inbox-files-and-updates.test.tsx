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

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

let server: {
  item: InboxItem;
  conversation: InboxConversation;
  /** Continuation pages by response cursor (or update cursor); a promise holds the read open until the test lets go. */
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
      requests.push(`${method} ${path}`);
      if (/\/inbox\/count$/.test(path)) return json(200, { needsYou: 1, blocking: 0 });
      if (/\/inbox$/.test(path))
        return json(200, { items: [server.item], nextCursor: null, skipped: 0 });
      const responseCursor =
        url.searchParams.get('responseCursor') ?? url.searchParams.get('updateCursor');
      if (/\/inbox\/items\//.test(path) && responseCursor)
        return json(200, {
          item: server.item,
          context: null,
          conversation: (await server.pages?.[responseCursor]) ?? null,
        });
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
      // Not this reader's to see, and a server fault: neither is "gone".
      if (file === 'DENIED') return json(403, { error: 'FORBIDDEN', message: 'Forbidden' });
      if (file === 'BROKEN') return json(500, { error: 'INTERNAL', message: 'Broken' });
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

function renderInbox(queries: { retry?: number; retryDelay?: number } = {}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false, ...queries },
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
    // "Open Proposal" alone would hide what the file is: the facts line describes the card.
    const facts = document.getElementById(card.getAttribute('aria-describedby') ?? '');
    expect(facts?.textContent).toContain('inbox-v2-proposal.pdf');
    expect(facts?.textContent).toContain(formatFileSize(2_560_000));
  });

  it('shows the same file attached twice as two cards', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    server.conversation = conversation({
      responses: [
        response('c1', 'Twice.', 5, [
          { kind: 'file', id: 'PDF', label: 'Proposal' },
          { kind: 'file', id: 'PDF', label: 'Proposal' },
        ]),
      ],
    });
    renderInbox();
    await waitFor(() =>
      expect(screen.getAllByRole('link', { name: 'Open Proposal' })).toHaveLength(2)
    );
    // React warns about a duplicate key; two of the same reference must not share one.
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
    errors.mockRestore();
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

  it('says a file deleted after its card was shown is gone, instead of keeping a live card', async () => {
    FILES.LATER = { filename: 'draft.pdf', mimeType: 'application/pdf', sizeBytes: 1_000 };
    try {
      server.conversation = conversation({
        responses: [
          response('c1', 'See the file.', 5, [{ kind: 'file', id: 'LATER', label: 'Draft' }]),
        ],
      });
      const { client } = renderInbox();
      const card = await screen.findByRole('link', { name: 'Open Draft' });
      await within(card).findByText('draft.pdf');
      // The file is deleted; the next read of its facts is refused.
      delete FILES.LATER;
      await act(async () => {
        await client.invalidateQueries();
      });
      const gone = await screen.findByTestId('inbox-file-card-unavailable');
      expect(within(gone).getByText('No longer in the library')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Open Draft' })).toBeNull();
    } finally {
      delete FILES.LATER;
    }
  });

  it('says a file is not the reader’s to see, without claiming it was deleted', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'See the file.', 5, [{ kind: 'file', id: 'DENIED', label: 'Budget' }]),
      ],
    });
    // The app's client retries a failed read once; this one does so at once.
    renderInbox({ retry: 1, retryDelay: 0 });
    const denied = await screen.findByTestId('inbox-file-card-unavailable');
    expect(within(denied).getByText('Budget')).toBeTruthy();
    expect(within(denied).getByText('Not available to you')).toBeTruthy();
    expect(within(denied).queryByText('No longer in the library')).toBeNull();
    expect(screen.queryByRole('link', { name: /Budget/ })).toBeNull();
    // Refused is an answer: it is asked once, not retried.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(requests.filter((request) => request.endsWith('/library/DENIED'))).toHaveLength(1);
  });

  it('keeps the card a working link when the file’s facts cannot be read', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'See the file.', 5, [{ kind: 'file', id: 'BROKEN', label: 'Report' }]),
      ],
    });
    renderInbox({ retryDelay: 0 });
    await screen.findByRole('link', { name: 'Open Report' });
    // A fault is worth one more try, unlike a refusal.
    await waitFor(() =>
      expect(requests.filter((request) => request.endsWith('/library/BROKEN'))).toHaveLength(2)
    );
    // Let the failed read land before looking at what the card became.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // A fault is not "gone": no tombstone, and the link still leads to the file.
    expect(screen.queryByTestId('inbox-file-card-unavailable')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open Report' }).getAttribute('href')).toContain(
      'BROKEN'
    );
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

  it('reads older edits when asked for more, and offers nothing once all are read', async () => {
    server.conversation = conversation({
      updates: [update('u2', 10, { textChanged: true, note: 'The newer edit.' })],
      nextUpdateCursor: 'older-notes',
      hasMore: true,
    });
    server.pages = {
      'older-notes': conversation({
        updates: [update('u1', 50, { titleChanged: true, note: 'The older edit.' })],
      }),
    };
    renderInbox();
    await screen.findByText('The newer edit.');
    // Older notes are read on request, not on their own.
    expect(screen.queryByText('The older edit.')).toBeNull();
    expect(requests.filter((r) => r.includes('/inbox/items/'))).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show more of the conversation' }));
    await screen.findByText('The older edit.');
    const notes = screen.getAllByTestId('inbox-update').map((node) => node.textContent ?? '');
    expect(notes[0]).toContain('The older edit.');
    expect(notes[1]).toContain('The newer edit.');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Show more of the conversation/ })).toBeNull()
    );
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

  it('announces a second edit in a row, which says the same words as the first', async () => {
    const { client } = renderInbox();
    await screen.findByTestId('inbox-conversation');
    const arrive = async (updates: InboxItemUpdateNote[]) => {
      server.conversation = conversation({ updates });
      await act(async () => {
        await client.invalidateQueries();
      });
    };
    await arrive([update('u1', 2, { titleChanged: true })]);
    const status = await screen.findByText('The agent updated this item.', {
      selector: 'p.sr-only',
    });
    // A status region is read out when its text changes: watch for a change, not for the words.
    let changes = 0;
    const observer = new MutationObserver((records) => {
      changes += records.length;
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    await arrive([update('u1', 2, { titleChanged: true }), update('u2', 1, { textChanged: true })]);
    await waitFor(() => expect(screen.getAllByTestId('inbox-update')).toHaveLength(2));
    await waitFor(() => {
      expect(changes).toBeGreaterThan(0);
      expect(status.textContent).toBe('The agent updated this item.');
    });
    observer.disconnect();
  });

  it('keeps a picked answer when an edit moves the answer controls to its note', async () => {
    const options = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    server.item = {
      ...inboxItem(),
      kind: 'question',
      answerSpec: { type: 'options', options, allowText: false },
    };
    const { client } = renderInbox();
    const ask = await screen.findByTestId('inbox-ask');
    const thursday = await within(ask).findByRole('radio', { name: 'Thu' });
    fireEvent.click(thursday);
    expect((thursday as HTMLInputElement).checked).toBe(true);
    (thursday as HTMLInputElement).focus();
    // The agent retitles the item while the reader is choosing.
    server.conversation = conversation({ updates: [update('u1', 1, { titleChanged: true })] });
    await act(async () => {
      await client.invalidateQueries();
    });
    const note = await screen.findByTestId('inbox-update');
    // One set of controls, now under the note, with the choice and the focus the reader had.
    expect(screen.getAllByTestId('inbox-answer-controls')).toHaveLength(1);
    const moved = within(note).getByRole('radio', { name: 'Thu' });
    expect(moved).toBe(thursday);
    expect((moved as HTMLInputElement).checked).toBe(true);
    expect(document.activeElement).toBe(moved);
    expect(within(ask).queryByRole('radio')).toBeNull();
  });
});

describe('where an item opens', () => {
  it('opens at the first agent turn since the item’s last reply when that reply is on an older page', () =>
    recordScrolls(async (scrolled) => {
      // The reply is further back in the chat than the first page of its history reaches.
      server.item = {
        ...inboxItem(),
        latestReply: {
          userId: 'user-1',
          name: 'Me',
          messageId: 'm1',
          repliedAt: new Date(minutesAgo(30)).toISOString(),
          deliveryState: null,
        },
      };
      server.conversation = conversation({
        replies: [],
        nextReplyCursor: 'older',
        hasMore: true,
        responses: [
          response('c0', 'An earlier response', 60),
          response('c1', 'Here is the PDF.', 20),
          response('c2', 'And one more thing.', 5),
        ],
      });
      renderInbox();
      await screen.findByText('And one more thing.');
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
    }));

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

  it('counts from the reader’s own reply when a teammate replied later', () =>
    recordScrolls(async (scrolled) => {
      server.conversation = conversation({
        replies: [
          reply('m1', 'Can you send the PDF?', 30),
          reply('m2', 'I would like it too.', 8, 'user-2'),
        ],
        responses: [response('c1', 'Here is the PDF.', 20), response('c2', 'Sent to both.', 5)],
      });
      renderInbox();
      await screen.findByText('Sent to both.');
      // c1 came after this reader's reply and before the teammate's: it is new to this reader.
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
    }));

  it('waits for the later pages before choosing where to open', () =>
    recordScrolls(async (scrolled) => {
      let release!: (page: InboxConversation) => void;
      server.conversation = conversation({
        replies: [reply('m1', 'Can you send the PDF?', 30)],
        responses: [response('c0', 'An earlier response', 60)],
        nextResponseCursor: 7,
        hasMore: true,
      });
      server.pages = {
        '7': new Promise<InboxConversation>((resolve) => {
          release = resolve;
        }),
      };
      renderInbox();
      await screen.findByText('Can you send the PDF?');
      await waitFor(() => expect(requests.some((r) => r.includes('/inbox/items/'))).toBe(true));
      // The first page alone would open at the reply; the newest turns are not known yet.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(scrolled).toEqual([]);
      await act(async () => {
        release(
          conversation({
            responses: [response('c1', 'Here is the PDF.', 20), response('c2', 'One more.', 5)],
          })
        );
      });
      await screen.findByText('One more.');
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
    }));

  it('holds the opening turn in place while the files above it load, until the reader takes over', () =>
    recordScrolls(async (scrolled) => {
      const observers: { fire: () => void; live: boolean; target: Element | null }[] = [];
      vi.stubGlobal(
        'ResizeObserver',
        class {
          private readonly entry: (typeof observers)[number] = {
            fire: () => {},
            live: false,
            target: null,
          };
          constructor(callback: () => void) {
            this.entry.fire = () => {
              if (this.entry.live) callback();
            };
            observers.push(this.entry);
          }
          observe(target: Element) {
            this.entry.live = true;
            this.entry.target = target;
          }
          unobserve() {}
          disconnect() {
            this.entry.live = false;
          }
        }
      );
      server.item = inboxItem([{ kind: 'file', id: 'PNG', label: 'Screenshot' }]);
      server.conversation = conversation({
        replies: [reply('m1', 'Can you send the PDF?', 30)],
        responses: [response('c1', 'Here is the PDF.', 20)],
      });
      renderInbox();
      await screen.findByText('Here is the PDF.');
      await waitFor(() => expect(scrolled).toEqual(['response:c1']));
      // Other parts of the page measure themselves too: this is the conversation's own watch.
      const thread = observers.filter(
        (observer) => observer.live && observer.target === screen.getByTestId('inbox-conversation')
      );
      expect(thread).toHaveLength(1);
      // The picture in the ask finishes loading and the thread grows: the turn is put back.
      act(() => thread.forEach((observer) => observer.fire()));
      expect(scrolled).toEqual(['response:c1', 'response:c1']);
      // The reader scrolls: from here the page is theirs.
      fireEvent.wheel(window);
      act(() => thread.forEach((observer) => observer.fire()));
      expect(scrolled).toEqual(['response:c1', 'response:c1']);
      expect(thread.every((observer) => !observer.live)).toBe(true);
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
