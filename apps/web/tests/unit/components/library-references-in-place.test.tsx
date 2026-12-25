/**
 * Every kind of Library reference outside the inbox opens the file in place: a markdown link in a
 * chat message or inbox body, an idea's Related row, and a workflow step's output chip. The inbox
 * chip itself is covered end to end in `tests/unit/pages/inbox-library-preview.test.tsx`.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FileText } from 'lucide-react';
import type { ReactNode } from 'react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

// The provider lazy-loads the viewer; load it once up front so the first test is not timed on it.
await import('../../../src/components/library/LibraryFilePreview');
const { LibraryPreviewProvider } =
  await import('../../../src/components/library/LibraryPreviewProvider');
const { LIBRARY_PREVIEW_STATE_KEY } =
  await import('../../../src/components/library/library-preview-context');
const { RenderedMarkdown } = await import('../../../src/components/MarkdownRenderer');
const { LibraryFileLink } = await import('../../../src/components/library/LibraryFileLink');
const { useLibraryPreview } =
  await import('../../../src/components/library/library-preview-context');
type OpenLibraryFile = NonNullable<ReturnType<typeof useLibraryPreview>>;
const { LinkedWorkRow } = await import('../../../src/components/linked-work');
const { OutputChip } = await import('../../../src/pages/automation/workflows/ui');
const { artifactLink } = await import('../../../src/pages/automation/workflows/links');
const { parseLibraryFileHref } = await import('../../../src/lib/project-routes');

let location = { pathname: '', search: '', state: null as unknown };
function Probe() {
  const current = useLocation();
  location = { pathname: current.pathname, search: current.search, state: current.state };
  return null;
}

function renderInPlace(ui: ReactNode, withProvider = true) {
  // Metadata never resolves: these tests are about where the click goes, not the viewer.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => undefined))
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Layout = () =>
    withProvider ? (
      <LibraryPreviewProvider>
        <Outlet />
        <Probe />
      </LibraryPreviewProvider>
    ) : (
      <>
        <Outlet />
        <Probe />
      </>
    );
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/projects/p1/chat/s1']}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/projects/:id/chat/:sessionId" element={ui} />
            <Route path="*" element={<h1>Elsewhere</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const openedPreview = () =>
  (location.state as Record<string, unknown> | null)?.[LIBRARY_PREVIEW_STATE_KEY];

describe('markdown links to Library files', () => {
  it('a relative Library link in a message opens the preview in place', async () => {
    renderInPlace(
      <RenderedMarkdown content="See [the plan](/projects/p1/library?preview=F9&commentThread=t2)." />
    );
    const link = screen.getByRole('link', { name: 'the plan' });
    expect(link).not.toHaveAttribute('target');

    fireEvent.click(link);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(location.pathname).toBe('/projects/p1/chat/s1');
    expect(openedPreview()).toMatchObject({ projectId: 'p1', fileId: 'F9', commentThreadId: 't2' });
  });

  it('an absolute Library link on this app opens in place too', async () => {
    renderInPlace(
      <RenderedMarkdown
        content={`[report](${window.location.origin}/projects/p1/library?preview=F3)`}
      />
    );
    fireEvent.click(screen.getByRole('link', { name: 'report' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(openedPreview()).toMatchObject({ fileId: 'F3' });
  });

  it('other links still open in a new tab', () => {
    renderInPlace(
      <RenderedMarkdown content="[docs](https://example.com/projects/p1/library?preview=F3) and [chat](/projects/p1/chat/s2)" />
    );
    expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('link', { name: 'chat' })).toHaveAttribute('target', '_blank');
    // Liveness: the paragraph rendered, so the absence of a dialog is not a blank render.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('outside the provider a Library link is a plain new-tab link', () => {
    renderInPlace(<RenderedMarkdown content="[plan](/projects/p1/library?preview=F9)" />, false);
    expect(screen.getByRole('link', { name: 'plan' })).toHaveAttribute('target', '_blank');
  });
});

describe('Related rows and workflow outputs', () => {
  it("an idea's Related file row opens the preview in place", async () => {
    renderInPlace(
      <LinkedWorkRow
        icon={FileText}
        accent="var(--sam-color-fg-muted)"
        title="retry-schedules.md"
        libraryFile={{ projectId: 'p1', fileId: 'file-1', filename: 'retry-schedules.md' }}
      />
    );
    const row = screen.getByRole('link', { name: /retry-schedules\.md/ });
    expect(row).toHaveAttribute('href', '/projects/p1/library?preview=file-1');

    fireEvent.click(row);

    expect(await screen.findByRole('dialog', { name: 'retry-schedules.md' })).toBeInTheDocument();
    expect(location.pathname).toBe('/projects/p1/chat/s1');
  });

  it("a workflow step's Library output opens the preview in place", async () => {
    const link = artifactLink({ type: 'library_file', ref: '01M5H0Z9X1Y2Z3A4B5C6D7E8F9' }, 'p1');
    renderInPlace(<OutputChip link={link} />);

    fireEvent.click(screen.getByRole('link', { name: /Library file/ }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(location.pathname).toBe('/projects/p1/chat/s1');
    expect(openedPreview()).toMatchObject({ fileId: '01M5H0Z9X1Y2Z3A4B5C6D7E8F9' });
  });
});

describe('a preview replaced by another file', () => {
  it('returns focus to the page control that opened the first one', async () => {
    let open: OpenLibraryFile | null = null;
    function Capture() {
      open = useLibraryPreview();
      return null;
    }
    renderInPlace(
      <>
        <LibraryFileLink projectId="p1" fileId="A" filename="a.md">
          Plan A
        </LibraryFileLink>
        <Capture />
      </>
    );
    const chip = screen.getByRole('link', { name: 'Plan A' });
    chip.focus();
    fireEvent.click(chip);
    const first = await screen.findByRole('dialog', { name: 'a.md' });

    // A link inside the first viewer has focus when it opens file B in its place.
    within(first).getByRole('button', { name: 'Close preview' }).focus();
    act(() => open!({ projectId: 'p1', fileId: 'B', filename: 'b.md' }));
    expect(await screen.findByRole('dialog', { name: 'b.md' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(chip).toHaveFocus();
    expect(location.pathname).toBe('/projects/p1/chat/s1');
  });
});

describe('a preview opened from inside another viewer', () => {
  it('returns focus into that viewer after a replaced preview closes', async () => {
    let open: OpenLibraryFile | null = null;
    function Capture() {
      open = useLibraryPreview();
      return null;
    }
    // Stands in for the Library page's own viewer, which carries the same root marker.
    renderInPlace(
      <div data-library-preview-root="">
        <button type="button">Link in the Library viewer</button>
        <Capture />
      </div>
    );
    const underlying = screen.getByRole('button', { name: 'Link in the Library viewer' });
    underlying.focus();
    act(() => open!({ projectId: 'p1', fileId: 'A', filename: 'a.md' }));
    const first = await screen.findByRole('dialog', { name: 'a.md' });
    within(first).getByRole('button', { name: 'Close preview' }).focus();
    act(() => open!({ projectId: 'p1', fileId: 'B', filename: 'b.md' }));
    expect(await screen.findByRole('dialog', { name: 'b.md' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(underlying).toHaveFocus();
  });
});

describe('parseLibraryFileHref', () => {
  const origin = 'https://app.example.org';
  it('reads the file, project and thread from a Library preview link', () => {
    expect(
      parseLibraryFileHref('/projects/p%2D1/library?preview=F1&commentThread=t1', origin)
    ).toEqual({ projectId: 'p-1', fileId: 'F1', commentThreadId: 't1' });
    expect(parseLibraryFileHref(`${origin}/projects/p1/library?preview=F1`, origin)).toEqual({
      projectId: 'p1',
      fileId: 'F1',
      commentThreadId: null,
    });
  });

  it('resolves a relative link against the page it is on', () => {
    expect(
      parseLibraryFileHref('../library?preview=F1', origin, `${origin}/projects/p1/ideas/i1`)
    ).toEqual({ projectId: 'p1', fileId: 'F1', commentThreadId: null });
  });

  it('rejects other origins, other pages and links without a file', () => {
    expect(
      parseLibraryFileHref('https://evil.example/projects/p1/library?preview=F1', origin)
    ).toBe(null);
    expect(parseLibraryFileHref('/projects/p1/library', origin)).toBeNull();
    expect(parseLibraryFileHref('/projects/p1/ideas?preview=F1', origin)).toBeNull();
    expect(parseLibraryFileHref('/projects/p1/library/x?preview=F1', origin)).toBeNull();
    expect(parseLibraryFileHref('/projects/%E0%A4%A/library?preview=F1', origin)).toBeNull();
  });

  // Both ids go into an API path. A link whose ids could steer that path is not a Library link.
  it('rejects ids that are not ids', () => {
    for (const href of [
      '/projects/..%2F..%2Fauth%2Ffoo%3Fa%3Db%23/library?preview=x',
      '/projects/p%2F1/library?preview=F1',
      '/projects/p%201/library?preview=F1',
      '/projects/p1%3Fx%3D1/library?preview=F1',
      '/projects/p1/library?preview=..',
      '/projects/p1/library?preview=a%2Fb',
      '/projects/p1/library?preview=a%3Fb',
      `/projects/${'p'.repeat(65)}/library?preview=F1`,
    ])
      expect(parseLibraryFileHref(href, origin), href).toBeNull();
  });
});
