/**
 * Inbox v2, slice 3: a file shows as what it is. Pictures and videos as pictures, neighbours in
 * a grid, and Library pictures placed in the text of an ask or a response.
 *
 * Driven through the real inbox page and conversation, with the network mocked at `fetch`.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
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
const { failStillTwice } = await import('../../helpers/still-read');
const { resetStillTurnsForTests } = await import('../../../src/components/file-card/still-queue');

const previewOf = (id: string) => `/api/projects/p1/library/${id}/preview`;
const responseTurn = async (text: string) =>
  (await screen.findByText(text)).closest('[data-testid="inbox-response"]') as HTMLElement;
/** Every element the page asked the browser to load a picture or a video for. */
const mediaSources = () =>
  [...document.querySelectorAll('img, video')].map((el) => el.getAttribute('src') ?? '');

beforeEach(() => {
  mobile.value = false;
  resetInboxServer();
  resetStillTurnsForTests();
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
    // The picture is asked for once its turn comes (`still-queue.ts`).
    const img = await within(tile).findByRole('img', { name: 'The failure' });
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
    // The name says it is a video, and its length describes it once known.
    expect(tile).toHaveAttribute('aria-label', 'Open video Walkthrough');
    const frame = await within(tile).findByTestId('file-video-frame');
    expect(frame.getAttribute('src')).toContain(`${previewOf('MP4')}?maxBytes=`);
    expect(frame.getAttribute('src')).toMatch(/#t=0\.1$/);
    expect(frame).toHaveAttribute('preload', 'metadata');
    expect(frame).not.toHaveAttribute('controls');
    Object.defineProperty(frame, 'duration', { value: 40 });
    fireEvent.loadedMetadata(frame);
    const length = within(tile).getByTestId('file-video-length');
    expect(length).toHaveTextContent('0:40');
    expect(tile.getAttribute('aria-describedby')).toBe(length.id);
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

    await waitFor(() => expect(within(turn).getAllByTestId('inbox-file-cell')).toHaveLength(2));
    const cells = within(turn).getAllByTestId('inbox-file-cell');
    expect(cells.map((cell) => within(cell).getByRole('link').getAttribute('aria-label'))).toEqual([
      'Open Before',
      'Open video After',
    ]);
    for (const cell of cells) {
      expect(cell.className).not.toContain('col-span-2');
      expect(within(cell).getByTestId('file-still-tile').className).toContain('aspect-[4/3]');
    }
    // The document takes the full row, under the pair.
    const card = within(turn).getByRole('link', { name: 'Open Report' });
    expect(card).toHaveAttribute('data-testid', 'inbox-file-card');
    expect(card.closest('li')!.className).toContain('col-span-2');
    // One list, in the agent's order.
    expect(within(turn).getByTestId('inbox-file-list').children).toHaveLength(3);
  });

  it('never takes a picture off the page to make room for its neighbour', async () => {
    let letGo = () => {};
    server.fileGate = { MP4: new Promise<void>((resolve) => (letGo = resolve)) };
    server.conversation = conversation({
      responses: [response('c1', 'Two files.', 5, [link('PNG', 'Before'), link('MP4', 'After')])],
    });
    renderInbox();
    const turn = await responseTurn('Two files.');

    // The first file's facts are in and its picture is being read; the second's are not.
    const before = await within(turn).findByRole('img', { name: 'Before' });
    const item = before.closest('li')!;
    expect(item.className).toContain('col-span-2');
    expect(within(turn).queryByTestId('inbox-file-cell')).toBeNull();

    letGo();
    await waitFor(() => expect(within(turn).getAllByTestId('inbox-file-cell')).toHaveLength(2));
    // The same element, in the same list item: it was laid out again, not read again.
    expect(within(turn).getByRole('img', { name: 'Before' })).toBe(before);
    expect(before.closest('li')).toBe(item);
    expect(before.isConnected).toBe(true);
    expect(mediaSources().filter((src) => src.includes(previewOf('PNG')))).toHaveLength(1);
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
    expect(within(turn).queryByTestId('inbox-file-cell')).toBeNull();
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
    await within(turn).findByRole('img');

    await failStillTwice(() => within(turn).getByRole('img'));

    const card = await within(turn).findByTestId('inbox-file-card');
    expect(card).toHaveAttribute('aria-label', 'Open The failure');
    expect(within(card).getByText('today-failure.png')).toBeInTheDocument();
    expect(within(turn).queryByTestId('inbox-file-tile')).toBeNull();
    // The picture that would not draw is not asked for a third time as a thumbnail.
    expect(within(card).getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    expect(turn.querySelector('img, video')).toBeNull();
  });

  it('gives a picture that will not draw the full row, and its neighbour too', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'A pair.', 5, [link('PNG', 'Before'), link('MP4', 'After')])],
    });
    renderInbox();
    const turn = await responseTurn('A pair.');
    await waitFor(() => expect(within(turn).getAllByTestId('inbox-file-cell')).toHaveLength(2));
    await within(turn).findByRole('img', { name: 'Before' });

    await failStillTwice(() => within(turn).getByRole('img', { name: 'Before' }));

    const card = await within(turn).findByTestId('inbox-file-card');
    expect(card.closest('li')!.className).toContain('col-span-2');
    // Alone now, the video is at its own shape and width.
    expect(within(turn).queryByTestId('inbox-file-cell')).toBeNull();
    expect(within(turn).getByTestId('file-still-tile').className).toContain('aspect-video');
  });

  it('tries a picture again once the file behind it has been replaced', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'One.', 5, [link('PNG', 'Before')])],
    });
    const { client } = renderInbox();
    const turn = await responseTurn('One.');
    const first = await within(turn).findByRole('img', { name: 'Before' });
    const asked = first.getAttribute('src');

    await failStillTwice(() => within(turn).getByRole('img', { name: 'Before' }));
    await within(turn).findByTestId('inbox-file-card');
    expect(within(turn).queryByRole('img', { name: 'Before' })).toBeNull();

    // Replaced under the same id: the harness stamps a new version on every read of the facts.
    await act(async () => {
      await client.invalidateQueries();
    });

    const again = await within(turn).findByRole('img', { name: 'Before' });
    expect(again.getAttribute('src')).toContain(`${previewOf('PNG')}?maxBytes=`);
    expect(again.getAttribute('src')).not.toBe(asked);
  });

  it('says a PDF is gone when reading it finds it deleted since its facts were read', async () => {
    server.conversation = conversation({
      responses: [response('c1', 'The report.', 5, [link('PDF', 'Report')])],
    });
    const screenEdge = installIntersectionObserver();
    renderInbox();
    const turn = await responseTurn('The report.');
    await within(turn).findByRole('link', { name: 'Open Report' });

    // Deleted while the reader had the item open. The harness answers every read of a file's
    // bytes with 404.
    server.gone = new Set(['PDF']);
    screenEdge.reveal(turn);

    const gone = await within(turn).findByTestId('inbox-file-card-unavailable');
    expect(gone).toHaveTextContent('No longer in the library');
    expect(within(turn).queryByRole('link', { name: 'Open Report' })).toBeNull();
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
    expect((await within(tile).findByRole('img')).getAttribute('src')).toContain(previewOf('PNG'));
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
    expect(frame.closest('a')).toHaveAttribute('aria-label', 'Open video The fix');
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
    ).toEqual(['Open Before', 'Open video After']);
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

  // An embed is read as soon as it is on the page, with the reader's access. The text must not
  // choose where that request goes.
  it('does not read a file of another project, or any other path, for a picture in the text', async () => {
    const origin = window.location.origin;
    server.item = inboxItem({
      body: [
        'Three pictures:',
        `![theirs](${origin}/projects/p2/library?preview=PNG)`,
        '![steered](/projects/..%2F..%2Fauth%2Ffoo%3Fa%3Db%23/library?preview=x)',
        '![ours](library:PNG)',
      ].join('\n\n'),
    });
    renderInbox();

    // Liveness: the picture of this project's file is shown.
    const ours = await screen.findByTestId('markdown-embed-tile');
    expect(ours).toHaveAttribute('aria-label', 'Open ours');
    // The other two are links the reader may follow, and nothing was asked for them.
    expect(screen.getByRole('link', { name: 'theirs' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'steered' })).toBeInTheDocument();
    expect(screen.getAllByTestId('markdown-embed-tile')).toHaveLength(1);
    expect(requests.filter((request) => request.includes('/projects/p2'))).toEqual([]);
    expect(requests.filter((request) => /auth|foo|\.\./.test(request))).toEqual([]);
    expect(requests.filter((request) => request.includes('/library/'))).toEqual([
      'GET /api/projects/p1/library/PNG',
    ]);
  });

  it('keeps a picture written inside a link the words of that one link', async () => {
    server.item = inboxItem({
      body: [
        'Badges:',
        '[![build status](https://tracker.example/badge.png)](https://ci.example/run/1)',
        '[![the chart](library:PNG)](https://docs.example/chart)',
        'And ![alone](library:PNG) outside a link.',
      ].join('\n\n'),
    });
    renderInbox();

    // Liveness: the picture outside a link is still shown in place.
    expect(await screen.findByTestId('markdown-embed-tile')).toHaveAttribute(
      'aria-label',
      'Open alone'
    );
    expect(screen.getByRole('link', { name: 'build status' })).toHaveAttribute(
      'href',
      'https://ci.example/run/1'
    );
    expect(screen.getByRole('link', { name: 'the chart' })).toHaveAttribute(
      'href',
      'https://docs.example/chart'
    );
    // One target each: no link inside a link, and no card inside one.
    expect(document.querySelector('a a')).toBeNull();
    expect(screen.getAllByTestId('markdown-embed-tile')).toHaveLength(1);
    expect(mediaSources().filter((src) => src.includes('tracker.example'))).toEqual([]);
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
