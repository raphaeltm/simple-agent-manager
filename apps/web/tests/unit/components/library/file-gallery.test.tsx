/**
 * One gallery over a conversation: files opened from any card page to the others in page order,
 * whether an agent's (Library) or a person's (sent with a message), in one viewer.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import {
  type Location,
  MemoryRouter,
  type NavigateFunction,
  useLocation,
  useNavigate,
} from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

// Loaded lazily by the provider; loaded here so no test is timed on it.
await import('../../../../src/components/library/LibraryFilePreview');
await import('../../../../src/components/sent-attachments/SentFilePreview');
const { FileGalleryScope } = await import('../../../../src/components/library/FileGalleryScope');
const { LibraryFileCard } = await import('../../../../src/components/library/LibraryFileCard');
const { LibraryPreviewProvider } =
  await import('../../../../src/components/library/LibraryPreviewProvider');
const { SentAttachments } =
  await import('../../../../src/components/sent-attachments/SentAttachments');

const scrolled = vi.fn();
beforeEach(() => {
  scrolled.mockReset();
  Element.prototype.scrollIntoView = function scrollIntoView() {
    scrolled(this.getAttribute('aria-label'));
  };
  // Nothing resolves: these tests are about which file is open, not its contents.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => undefined))
  );
});

const agentFile = (id: string) => (
  <LibraryFileCard projectId="p1" fileId={id} label={`${id}.png`} />
);

const sent = (
  <SentAttachments
    projectId="p1"
    sessionId="s1"
    attachments={[{ uploadId: 'u1', filename: 'mine.png', size: 900, contentType: 'image/png' }]}
  />
);

let router: { location: Location; navigate: NavigateFunction };
function RouterProbe() {
  router = { location: useLocation(), navigate: useNavigate() };
  return null;
}

function show(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/inbox']}>
        <LibraryPreviewProvider>{ui}</LibraryPreviewProvider>
        <RouterProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
const opened = (name: string) => screen.findByRole('dialog', { name });

describe('a gallery of files', () => {
  it('pages across an agent’s and a person’s files, and lands on the last one', async () => {
    show(
      <FileGalleryScope id="thread">
        {agentFile('first')}
        {sent}
        {agentFile('last')}
      </FileGalleryScope>
    );
    fireEvent.click(screen.getByRole('link', { name: 'Open last.png' }));
    expect(await opened('last.png')).toHaveTextContent('3 of 3');

    press('ArrowRight'); // The end stops.
    expect(await opened('last.png')).toHaveTextContent('3 of 3');

    press('ArrowLeft');
    const mine = await opened('mine.png');
    expect(mine).toHaveTextContent('2 of 3');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    // The Library viewer's own window, not the chat's attachment viewer.
    expect(mine.closest('[data-library-preview-root]')).not.toBeNull();

    press('ArrowLeft');
    expect(await opened('first.png')).toHaveTextContent('1 of 3');
    expect(scrolled).toHaveBeenLastCalledWith('Open first.png');

    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    const first = screen.getByRole('link', { name: 'Open first.png' });
    await vi.waitFor(() => expect(first).toHaveFocus());
    expect(first).toHaveAttribute('data-gallery-landed');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('counts a card that arrives above while a file is open', async () => {
    let addEarlier = () => {};
    function Thread() {
      const [earlier, setEarlier] = useState(false);
      addEarlier = () => setEarlier(true);
      return (
        <FileGalleryScope id="thread">
          {earlier && agentFile('earlier')}
          {agentFile('one')}
          {agentFile('two')}
        </FileGalleryScope>
      );
    }
    show(<Thread />);
    fireEvent.click(screen.getByRole('link', { name: 'Open one.png' }));
    expect(await opened('one.png')).toHaveTextContent('1 of 2');
    act(() => addEarlier());
    expect(await opened('one.png')).toHaveTextContent('2 of 3');
    press('ArrowLeft');
    expect(await opened('earlier.png')).toHaveTextContent('1 of 3');
  });

  it('keeps two galleries apart, and a file outside any opens alone', async () => {
    show(
      <>
        <FileGalleryScope id="thread">
          {agentFile('a1')}
          {agentFile('a2')}
        </FileGalleryScope>
        <FileGalleryScope id="other">{agentFile('b1')}</FileGalleryScope>
        {agentFile('alone')}
      </>
    );
    fireEvent.click(screen.getByRole('link', { name: 'Open a2.png' }));
    expect(await opened('a2.png')).toHaveTextContent('2 of 2');
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('link', { name: 'Open alone.png' }));
    await opened('alone.png');
    expect(screen.queryByRole('button', { name: 'Next attachment' })).toBeNull();
  });

  const three = (
    <FileGalleryScope id="thread">
      {agentFile('first')}
      {agentFile('middle')}
      {agentFile('last')}
    </FileGalleryScope>
  );
  const openByClick = async (id: string) => {
    fireEvent.click(screen.getByRole('link', { name: `Open ${id}.png` }));
    return opened(`${id}.png`);
  };
  type Saved = { samLibraryPreview: { fileId: string; galleryItemId: string } };

  // Card ids are handed out again after a reload, and history state keeps the old one.
  it.each(['another card’s', 'no card’s'])(
    'finds the open file’s place when its saved id is %s',
    async (whose) => {
      show(three);
      await openByClick('first');
      const { samLibraryPreview: saved } = router.location.state as Saved;
      fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      act(() =>
        router.navigate('/inbox', {
          state: {
            samLibraryPreview: {
              projectId: 'p1',
              fileId: 'last',
              filename: 'last.png',
              galleryId: 'thread',
              galleryItemId: whose === 'no card’s' ? 'gone' : saved.galleryItemId,
            },
          },
        })
      );
      expect(await opened('last.png')).toHaveTextContent('3 of 3');
      press('ArrowLeft');
      expect(await opened('middle.png')).toHaveTextContent('2 of 3');
    }
  );

  it('moves one file for each press, also before the first has shown', async () => {
    show(three);
    await openByClick('last');
    const dialog = document.activeElement!;
    act(() => {
      fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
      fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    });
    expect(await opened('first.png')).toHaveTextContent('1 of 3');
  });

  it('leaves the browser’s own arrow shortcuts alone', async () => {
    show(three);
    await openByClick('last');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft', altKey: true });
    expect(await opened('last.png')).toHaveTextContent('3 of 3');
  });

  it('keeps focus on the button that paged, to the end of the list', async () => {
    show(three);
    await openByClick('last');
    const previous = () => screen.getByRole('button', { name: 'Previous attachment' });
    for (const [name, place] of [
      ['middle.png', '2 of 3'],
      ['first.png', '1 of 3'],
    ] as const) {
      previous().focus();
      fireEvent.click(previous());
      const dialog = await opened(name);
      await waitFor(() => expect(previous()).toHaveFocus());
      // What a screen reader says on arrival: the file, then where it is.
      expect(dialog).toHaveAccessibleDescription(place);
      expect(previous()).toHaveAccessibleDescription(place);
    }
    expect(previous()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(previous());
    expect(await opened('first.png')).toHaveTextContent('1 of 3');
  });

  it('says there may be more files while the conversation is not all on the page', async () => {
    const thread = (more: boolean) => (
      <FileGalleryScope id="thread" more={more}>
        {agentFile('one')}
        {agentFile('two')}
      </FileGalleryScope>
    );
    let finish = () => {};
    function Thread() {
      const [more, setMore] = useState(true);
      finish = () => setMore(false);
      return thread(more);
    }
    show(<Thread />);
    expect(await openByClick('two')).toHaveTextContent('2 of 2+');
    act(() => finish());
    expect(await opened('two.png')).not.toHaveTextContent('2 of 2+');
    expect(await opened('two.png')).toHaveTextContent('2 of 2');
  });

  it('stops counting a file that turns out to be gone while another is open', async () => {
    let refuse = () => {};
    const gone = new Promise<Response>((resolve) => {
      refuse = () => resolve(Response.json({ error: 'NOT_FOUND', message: 'x' }, { status: 404 }));
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) =>
        String(input).includes('gone') ? gone : new Promise(() => undefined)
      )
    );
    show(
      <FileGalleryScope id="thread">
        {agentFile('gone')}
        {agentFile('one')}
        {agentFile('two')}
      </FileGalleryScope>
    );
    expect(await openByClick('two')).toHaveTextContent('3 of 3');
    refuse();
    await screen.findByTestId('library-file-card-unavailable');
    expect(await opened('two.png')).toHaveTextContent('2 of 2');
  });

  it('steps back to the end when both presses come before the first has shown', async () => {
    show(three);
    await openByClick('last');
    const dialog = document.activeElement!;
    act(() => {
      fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
      fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    });
    expect(await opened('last.png')).toHaveTextContent('3 of 3');
    expect(screen.queryByRole('dialog', { name: 'middle.png' })).toBeNull();
  });

  it('says a lone file may not be the only one', async () => {
    show(
      <FileGalleryScope id="thread" more>
        {agentFile('one')}
      </FileGalleryScope>
    );
    expect(await openByClick('one')).toHaveTextContent('1 of 1+');
  });

  // After a reload the card can be on a page of the conversation that is not loaded yet.
  it('knows a file of its own is open before its card is on the page', async () => {
    const onOpenChange = vi.fn();
    const openFrom = (galleryId: string) =>
      act(() =>
        router.navigate('/inbox', {
          state: {
            samLibraryPreview: { projectId: 'p1', fileId: 'x', filename: 'x.png', galleryId },
          },
        })
      );
    show(
      <FileGalleryScope id="thread" onOpenChange={onOpenChange}>
        {agentFile('one')}
      </FileGalleryScope>
    );
    await openFrom('other');
    await opened('x.png');
    expect(onOpenChange).not.toHaveBeenCalledWith(true);
    await openFrom('thread');
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
  });
});
