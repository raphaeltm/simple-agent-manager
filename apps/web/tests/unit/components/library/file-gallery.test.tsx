/**
 * One gallery over a conversation: files opened from any card page to the others in page order,
 * whether an agent's (Library) or a person's (sent with a message), in one viewer.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { MemoryRouter } from 'react-router';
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

function show(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/inbox']}>
        <LibraryPreviewProvider>{ui}</LibraryPreviewProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
const opened = (name: string) => screen.findByRole('dialog', { name });

describe('a gallery of files', () => {
  it('pages across an agent’s and a person’s files, and lands on the last one', async () => {
    show(
      <FileGalleryScope>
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
        <FileGalleryScope>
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
        <FileGalleryScope>
          {agentFile('a1')}
          {agentFile('a2')}
        </FileGalleryScope>
        <FileGalleryScope>{agentFile('b1')}</FileGalleryScope>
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
});
