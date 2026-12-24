/**
 * Markdown images outside and inside a `MarkdownEmbedScope`. The inbox tests
 * (`inbox-file-pictures.test.tsx`) cover the scope through the real page; these pin what the
 * renderer does everywhere else, which must not change, and the URL check itself.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  libraryEmbedRef,
  markdownUrlTransform,
  shortLibraryRef,
} from '../../../src/components/markdown/markdown-embed-ref';
import { MarkdownEmbedScope } from '../../../src/components/markdown/MarkdownEmbeds';
import { RenderedMarkdown } from '../../../src/components/MarkdownRenderer';

vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function page(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </MemoryRouter>
  );
}
const outside = (content: string) => page(<RenderedMarkdown content={content} inline />);
const inside = (content: string) =>
  page(
    <MarkdownEmbedScope projectId="p1">
      <RenderedMarkdown content={content} inline />
    </MarkdownEmbedScope>
  );

describe('outside an embed scope (chat, ideas, the Library)', () => {
  it('renders an image as the plain image it always was', () => {
    outside('Look: ![a chart](https://cdn.example/chart.png "Chart")');
    const img = screen.getByRole('img', { name: 'a chart' });
    expect(img).toHaveAttribute('src', 'https://cdn.example/chart.png');
    expect(img).toHaveAttribute('title', 'Chart');
    expect(img.closest('p')).not.toBeNull();
    expect(screen.queryByTestId('markdown-embeds')).toBeNull();
  });

  it('shows the caption of a Library id it has no project for, and asks for nothing', () => {
    outside('See ![the chart](library:F1) above.');
    expect(screen.getByText('the chart').tagName).toBe('SPAN');
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[src^="library:"], [href^="library:"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not turn an app Library link used as an image into an embed', () => {
    outside(`![chart](${window.location.origin}/projects/p1/library?preview=F1)`);
    expect(screen.getByRole('img', { name: 'chart' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('inside an embed scope', () => {
  it('keeps a paragraph of text a paragraph', () => {
    inside('Just words.');
    expect(screen.getByText('Just words.').tagName).toBe('P');
    expect(screen.queryByTestId('markdown-embeds')).toBeNull();
  });

  it('makes a paragraph holding an embed a block, at the picture’s own shape', async () => {
    inside('Before the chart ![the chart](library:F1) and after it.');
    const block = await screen.findByTestId('markdown-embeds');
    // A card is not phrasing content: no <p> around it, and no grid for one picture in text.
    expect(block.tagName).toBe('DIV');
    expect(block.className).not.toContain('grid');
    expect(block).toHaveTextContent('Before the chart');
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      expect.stringContaining('/api/projects/p1/library/F1'),
    ]);
  });

  it('does not let a Library id through as a link target', () => {
    inside('[open](library:F1)');
    const link = screen.getByRole('link', { name: 'open' });
    expect(link.getAttribute('href')).not.toContain('library:');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the URL check', () => {
  const img = { type: 'element', tagName: 'img', properties: {}, children: [] } as const;
  const a = { type: 'element', tagName: 'a', properties: {}, children: [] } as const;

  it('lets a Library id through as an image source and nowhere else', () => {
    expect(markdownUrlTransform('library:01ABC', 'src', img)).toBe('library:01ABC');
    expect(markdownUrlTransform('library:01ABC', 'href', a)).toBe('');
    expect(markdownUrlTransform('library:01ABC', 'href', img)).toBe('');
    expect(markdownUrlTransform('library:01ABC', 'src', a)).toBe('');
  });

  it('applies the default check to everything else', () => {
    expect(markdownUrlTransform('javascript:alert(1)', 'src', img)).toBe('');
    expect(markdownUrlTransform('library:../../etc', 'src', img)).toBe('');
    expect(markdownUrlTransform('library:a b', 'src', img)).toBe('');
    expect(markdownUrlTransform('https://x.example/a.png', 'src', img)).toBe(
      'https://x.example/a.png'
    );
  });

  it('reads a file id only from a well-formed reference', () => {
    expect(shortLibraryRef('library:01ABC_def-9')).toBe('01ABC_def-9');
    expect(shortLibraryRef(' library:01ABC ')).toBe('01ABC');
    for (const bad of ['library:', 'library:.', 'library:..', 'library:a/b', 'Library:a', 'x'])
      expect(shortLibraryRef(bad)).toBeNull();
    expect(shortLibraryRef(`library:${'a'.repeat(65)}`)).toBeNull();
    expect(shortLibraryRef(undefined)).toBeNull();
  });

  it('names the file in the project being read, or the project its own link names', () => {
    expect(libraryEmbedRef('library:F1', 'p1')).toEqual({ projectId: 'p1', fileId: 'F1' });
    expect(
      libraryEmbedRef(`${window.location.origin}/projects/p2/library?preview=F2`, 'p1')
    ).toMatchObject({ projectId: 'p2', fileId: 'F2' });
    // Another site's URL shaped like a Library link is not one.
    expect(libraryEmbedRef('https://evil.example/projects/p1/library?preview=F1', 'p1')).toBeNull();
    expect(libraryEmbedRef('https://cdn.example/a.png', 'p1')).toBeNull();
    expect(libraryEmbedRef(undefined, 'p1')).toBeNull();
  });
});
