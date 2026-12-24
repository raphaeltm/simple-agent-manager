/**
 * Inbox v2, slice 3: a file shows as what it is. Pictures and videos as pictures, neighbours in
 * a grid, and Library pictures placed in the text of an ask or a response.
 *
 * Driven through the real inbox page and conversation, with the network mocked at `fetch`.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock('../../../src/hooks/useIsMobile', () => ({ useIsMobile: () => mobile.value }));
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

const harness = await import('./inbox-files-harness');
const { conversation, inboxItem, link, minutesAgo, renderInbox, requests, response } = harness;
const { resetInboxServer, server } = harness;
const { installIntersectionObserver } = await import('../../helpers/intersection-observer');

const previewOf = (id: string) => `/api/projects/p1/library/${id}/preview`;
const responseTurn = async (text: string) =>
  (await screen.findByText(text)).closest('[data-testid="inbox-response"]') as HTMLElement;
/** Every element the page asked the browser to load a picture or a video for. */
const mediaSources = () =>
  [...document.querySelectorAll('img, video')].map((el) => el.getAttribute('src') ?? '');

beforeEach(() => {
  mobile.value = false;
  resetInboxServer();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('attached pictures and videos', () => {
  it('shows a picture as the picture, named by what the agent called it', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'Here is the screenshot.', 5, [link('PNG', 'The failure')])],
    });
    renderInbox();
    const turn = await responseTurn('Here is the screenshot.');

    const tile = await within(turn).findByTestId('inbox-file-tile');
    expect(tile).toHaveAttribute('aria-label', 'Open The failure');
    const img = within(tile).getByRole('img', { name: 'The failure' });
    expect(img.getAttribute('src')).toContain(previewOf('PNG'));
    // A picture replaces the card: there is no second, card-shaped copy of the file.
    expect(within(turn).queryByTestId('inbox-file-card')).toBeNull();
  });

  it('shows a video as a frame with a play mark and its length, never a player', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'Here is the walkthrough.', 5, [link('MP4', 'Walkthrough')])],
    });
    renderInbox();
    const turn = await responseTurn('Here is the walkthrough.');

    const tile = await within(turn).findByTestId('inbox-file-tile');
    expect(tile).toHaveAttribute('aria-label', 'Open Walkthrough');
    const frame = within(tile).getByTestId('file-video-frame');
    expect(frame.getAttribute('src')).toContain(`${previewOf('MP4')}#t=0.1`);
    expect(frame).toHaveAttribute('preload', 'metadata');
    expect(frame).not.toHaveAttribute('controls');
    Object.defineProperty(frame, 'duration', { value: 40 });
    fireEvent.loadedMetadata(frame);
    expect(within(tile).getByTestId('file-video-length')).toHaveTextContent('0:40');
  });

  it('puts pictures that follow one another in a grid, and leaves a document a card', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'Three files.', 5, [
          link('PNG', 'Before'),
          link('MP4', 'After'),
          link('PDF', 'Report'),
        ]),
      ],
    });
    renderInbox();
    const turn = await responseTurn('Three files.');

    const grid = await within(turn).findByTestId('inbox-file-grid');
    expect(
      within(grid)
        .getAllByRole('link')
        .map((tile) => tile.getAttribute('aria-label'))
    ).toEqual(['Open Before', 'Open After']);
    const card = within(turn).getByRole('link', { name: 'Open Report' });
    expect(card).toHaveAttribute('data-testid', 'inbox-file-card');
    expect(grid.contains(card)).toBe(false);
  });

  it('does not group pictures a document stands between', async () => {
    server.conversation = conversation({
      responses: [
        response('c1', 'Apart.', 5, [
          link('PNG', 'Before'),
          link('PDF', 'Report'),
          link('PNG', 'After'),
        ]),
      ],
    });
    renderInbox();
    const turn = await responseTurn('Apart.');

    await waitFor(() => expect(within(turn).getAllByTestId('inbox-file-tile')).toHaveLength(2));
    expect(within(turn).queryByTestId('inbox-file-grid')).toBeNull();
    // The agent's order is kept.
    expect(
      within(turn)
        .getAllByRole('link', { name: /^Open / })
        .map((el) => el.getAttribute('aria-label'))
    ).toEqual(['Open Before', 'Open Report', 'Open After']);
  });

  it('falls back to a card when the picture will not draw', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'Broken picture.', 5, [link('PNG', 'The failure')])],
    });
    renderInbox();
    const turn = await responseTurn('Broken picture.');
    const tile = await within(turn).findByTestId('inbox-file-tile');

    fireEvent.error(within(tile).getByRole('img'));

    const card = await within(turn).findByTestId('inbox-file-card');
    expect(card).toHaveAttribute('aria-label', 'Open The failure');
    expect(within(card).getByText('today-failure.png')).toBeInTheDocument();
    expect(within(turn).queryByTestId('inbox-file-tile')).toBeNull();
  });

  it('requests no picture for a turn that is not on screen yet', async () => {
    const screenEdge = installIntersectionObserver();
    server.conversation = conversation({
      responses: [response('c1', 'Below the fold.', 5, [link('PNG', 'The failure')])],
    });
    renderInbox();
    const turn = await responseTurn('Below the fold.');
    await within(turn).findByTestId('inbox-file-tile');
    expect(mediaSources().filter((src) => src.includes('/preview'))).toEqual([]);

    screenEdge.reveal(turn);
    expect(mediaSources().filter((src) => src.includes(previewOf('PNG')))).toHaveLength(1);
  });

  it('reads nothing but the facts for the rows of "Files in this item"', async () => {
    server.conversation = conversation();
    server.files = [
      { link: link('PNG', 'Screenshot'), addedAt: minutesAgo(30), source: { kind: 'ask' } },
      { link: link('MP4', 'Walkthrough'), addedAt: minutesAgo(30), source: { kind: 'ask' } },
      { link: link('PDF', 'Proposal'), addedAt: minutesAgo(30), source: { kind: 'ask' } },
    ];
    renderInbox();
    const button = (await screen.findByTestId('inbox-files-button')) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const panel = await screen.findByTestId('inbox-files-panel');

    const rows = await within(panel).findAllByTestId('inbox-files-row');
    await within(rows[0]!).findByText(/PNG · /);
    await within(rows[2]!).findByText(/PDF · /);
    // Three rows, three cards: no picture, no frame, no cover, and no read of any file.
    expect(within(panel).getAllByTestId('inbox-file-card')).toHaveLength(3);
    expect(panel.querySelector('img, video')).toBeNull();
    expect(requests.filter((request) => request.includes('/preview'))).toEqual([]);
  });
});

describe('Library pictures placed in the text', () => {
  it('shows a picture named by its Library id in the ask, with its caption, opening in place', async () => {
    server.item = inboxItem({
      body: 'This is the failure:\n\n![The failure on 24 Dec](library:PNG)\n\nThe report is attached.',
    });
    renderInbox();

    // A working link from the first paint; a picture once the file's facts say it is one.
    const tile = await screen.findByTestId('markdown-embed-tile');
    expect(tile).toHaveAttribute('aria-label', 'Open The failure on 24 Dec');
    expect(within(tile).getByRole('img').getAttribute('src')).toContain(previewOf('PNG'));
    // The caption is on the page, not only in the picture's name.
    expect(tile.closest('figure')?.querySelector('figcaption')).toHaveTextContent(
      'The failure on 24 Dec'
    );
    // Read with the reader's access, from the item's own project.
    expect(requests).toContain('GET /api/projects/p1/library/PNG');
    // The text around it is still text.
    expect(screen.getByText('The report is attached.').tagName).toBe('P');

    fireEvent.click(tile);
    expect(await screen.findByRole('dialog', { name: 'today-failure.png' })).toBeInTheDocument();
  });

  it('shows one in an agent response, and by the file’s own app link too', async () => {
    const appLink = `${window.location.origin}/projects/p1/library?preview=MP4`;
    server.conversation = conversation({
      responses: [
        response('c1', `Fixed. Watch:\n\n![The fix](${appLink})\n\n![Before](library:PNG)`, 5),
      ],
    });
    renderInbox();
    const turn = (await screen.findByTestId('inbox-response')) as HTMLElement;

    const frame = await within(turn).findByTestId('file-video-frame');
    expect(frame.closest('a')).toHaveAttribute('aria-label', 'Open The fix');
    await waitFor(() => expect(within(turn).getAllByTestId('markdown-embed-tile')).toHaveLength(2));
    expect(within(turn).getByRole('link', { name: 'Open Before' })).toBeInTheDocument();
    // Each in its own paragraph: each at its own shape, not in a grid.
    for (const block of within(turn).getAllByTestId('markdown-embeds'))
      expect(block.className).not.toContain('grid');
  });

  it('puts two or more alone in one paragraph in a grid', async () => {
    server.item = inboxItem({
      body: 'Before and after:\n\n![Before](library:PNG)\n![After](library:MP4)',
    });
    renderInbox();

    await waitFor(() => expect(screen.getAllByTestId('markdown-embed-tile')).toHaveLength(2));
    const blocks = screen.getAllByTestId('markdown-embeds');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.className).toContain('grid-cols-2');
    expect(
      within(blocks[0]!)
        .getAllByTestId('markdown-embed-tile')
        .map((tile) => tile.getAttribute('aria-label'))
    ).toEqual(['Open Before', 'Open After']);
    expect(within(blocks[0]!).getAllByTestId('file-still-tile')[0]!.className).toContain(
      'aspect-[4/3]'
    );
  });

  it('shows a document placed in the text as a card', async () => {
    server.item = inboxItem({ body: 'Read this:\n\n![The proposal](library:PDF)' });
    renderInbox();

    const card = await screen.findByRole('link', { name: 'Open The proposal' });
    expect(card).toHaveAttribute('data-testid', 'markdown-embed-card');
    expect(await within(card).findByText('inbox-v2-proposal.pdf')).toBeInTheDocument();
  });

  it('says so when the file is gone, or is not the reader’s to see', async () => {
    server.item = inboxItem({
      body: 'Two files:\n\n![The old chart](library:GONE)\n\n![The private one](library:DENIED)',
    });
    renderInbox();

    const unavailable = await screen.findAllByTestId('markdown-embed-card-unavailable');
    await waitFor(() =>
      expect(screen.getAllByTestId('markdown-embed-card-unavailable')).toHaveLength(2)
    );
    expect(unavailable[0]).toHaveTextContent('The old chart');
    const [gone, denied] = screen.getAllByTestId('markdown-embed-card-unavailable');
    expect(gone).toHaveTextContent('No longer in the library');
    expect(denied).toHaveTextContent('Not available to you');
    expect(mediaSources().filter((src) => src.includes('/preview'))).toEqual([]);
  });

  it('never loads an image from another site: it stays a link', async () => {
    server.item = inboxItem({
      body: 'A tracker: ![a chart](https://tracker.example/pixel.png?who=reader)',
    });
    server.conversation = conversation({
      responses: [response('c1', 'And here ![again](https://tracker.example/two.png).', 5)],
    });
    renderInbox();

    const first = await screen.findByRole('link', { name: 'a chart' });
    expect(first).toHaveAttribute('href', 'https://tracker.example/pixel.png?who=reader');
    expect(first).toHaveAttribute('rel', 'noreferrer noopener');
    expect(await screen.findByRole('link', { name: 'again' })).toHaveAttribute(
      'href',
      'https://tracker.example/two.png'
    );
    // Liveness beside the absence: the item is on the page, and nothing asks the other site.
    expect(screen.getByText(/A tracker:/)).toBeInTheDocument();
    expect(mediaSources().filter((src) => src.includes('tracker.example'))).toEqual([]);
    expect(requests.filter((request) => request.includes('tracker.example'))).toEqual([]);
  });

  it('renders an image with an unsafe target as its caption only', async () => {
    server.item = inboxItem({ body: 'Unsafe: ![click me](javascript:alert(1))' });
    renderInbox();

    const caption = await screen.findByText('click me');
    expect(caption.tagName).toBe('SPAN');
    expect(caption.closest('a')).toBeNull();
    expect(document.querySelector('[href^="javascript"], [src^="javascript"]')).toBeNull();
  });
});
