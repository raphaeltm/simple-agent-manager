/**
 * What the inbox file tests share: fixtures, a `fetch` that answers as the API does, and the
 * real inbox page rendered inside the app's `LibraryPreviewProvider`.
 *
 * A test file mocks `useIsMobile` and `useAuth` itself (a mock belongs to the file that declares
 * it) and imports this module after them.
 */
import '../../../src/components/library/LibraryFilePreview';

import type {
  InboxConversation,
  InboxItem,
  InboxItemFile,
  InboxItemUpdateNote,
  InboxLink,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router';
import { vi } from 'vitest';

import { LibraryPreviewProvider } from '../../../src/components/library/LibraryPreviewProvider';
import { InboxPage } from '../../../src/pages/inbox/InboxPage';

export const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

export const FILES: Record<string, { filename: string; mimeType: string; sizeBytes: number }> = {
  PDF: { filename: 'inbox-v2-proposal.pdf', mimeType: 'application/pdf', sizeBytes: 2_560_000 },
  PNG: { filename: 'today-failure.png', mimeType: 'image/png', sizeBytes: 412_000 },
  MP4: { filename: 'walkthrough.mp4', mimeType: 'video/mp4', sizeBytes: 9_000_000 },
};
export const link = (id: string, label: string | null): InboxLink => ({ kind: 'file', id, label });

export function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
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
  } as InboxItem;
}

export const reply = (id: string, content: string, minutes: number, userId = 'user-1') => ({
  id,
  content,
  createdAt: minutesAgo(minutes),
  userId,
  attachments: [],
});
export const response = (id: string, body: string, minutes: number, links: InboxLink[] = []) => ({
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
export const update = (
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
export const conversation = (overrides: Partial<InboxConversation> = {}): InboxConversation => ({
  replies: [],
  responses: [],
  updates: [],
  nextUpdateCursor: null,
  nextReplyCursor: null,
  nextResponseCursor: null,
  hasMore: false,
  ...overrides,
});
export const latestReply = (minutes: number, userId = 'user-1') => ({
  userId,
  name: 'Me',
  messageId: 'm1',
  repliedAt: new Date(minutesAgo(minutes)).toISOString(),
  deliveryState: null,
});

export function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export type InboxTestServer = {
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
  /** A file's facts are held open until the test lets go. */
  fileGate?: Record<string, Promise<void>>;
  /** Files deleted since the page first read them: their facts are 404 from now on. */
  gone?: Set<string>;
  /** Continuation pages by cursor; a promise holds the read open until the test lets go. */
  pages?: Record<string, InboxConversation | Promise<InboxConversation>>;
};

/** What the mocked API serves. A test changes it before rendering; `reset()` starts it over. */
export const server = {} as InboxTestServer;
/** Every request the page made, as `METHOD path?query`. */
export const requests: string[] = [];

/** A fresh server with one item and an empty conversation, and `fetch` answering from it. */
export function resetInboxServer() {
  for (const key of Object.keys(server)) delete (server as Record<string, unknown>)[key];
  Object.assign(server, { item: inboxItem(), conversation: conversation() });
  requests.length = 0;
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
      if (file) await server.fileGate?.[file];
      if (file && FILES[file] && !server.gone?.has(file))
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

export function renderInbox({
  open = true,
  queries = {},
}: { open?: boolean; queries?: { retry?: number; retryDelay?: number } } = {}) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, refetchOnWindowFocus: false, ...queries },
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

/**
 * Records what the page scrolled to: a turn's key, or the test id of anything else.
 * `turnsOnly` leaves out everything that is not a conversation turn.
 */
export function recordScrolls(run: (scrolled: string[]) => Promise<void>, turnsOnly = false) {
  const scrolled: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) {
    const key = this.getAttribute('data-entry-key');
    if (key) scrolled.push(key);
    else if (!turnsOnly) scrolled.push(this.getAttribute('data-testid') ?? this.tagName);
  };
  return run(scrolled).finally(() => {
    Element.prototype.scrollIntoView = original;
  });
}
