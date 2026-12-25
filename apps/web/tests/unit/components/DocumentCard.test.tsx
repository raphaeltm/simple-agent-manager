import type { ToolCallItem } from '@simple-agent-manager/acp-client';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetPdfCoversForTests } from '../../../src/components/file-card/pdf-cover';
import {
  FILE_STILL_MAX_BYTES,
  resetStillTurnsForTests,
} from '../../../src/components/file-card/still-queue';
import { DocumentCard } from '../../../src/components/project-message-view/tool-cards/DocumentCard';
import { matchToolCard } from '../../../src/components/project-message-view/tool-cards/registry';
import { pdfEngine, resetPdfEngine, stubCanvasDataUrl } from '../../helpers/pdf-engine-mock';
import { renderWithPreviewProviders as render } from '../../helpers/preview-providers';
import { failStillTwice } from '../../helpers/still-read';

vi.mock('pdfjs-dist', async () =>
  (await import('../../helpers/pdf-engine-mock')).pdfEngineModule()
);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));

// The file preview reads the linked-work query, which is scoped by the signed-in identity.
// `AuthContext` is module-private, so the hook is mocked rather than the provider mounted.
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-preview' }, isSuperadmin: false, isLoading: false }),
}));

// Nothing is linked in these tests, so the provenance strip renders nothing and the preview's
// own behaviour is what is under test. `file-linked-work.test.tsx` covers the strip itself.
vi.mock('../../../src/lib/api/links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/links')>()),
  getLibraryFileLinks: vi.fn().mockResolvedValue({
    sessions: { items: [], total: 0, truncated: false, totalIsLowerBound: false },
    ideas: { items: [], total: 0, truncated: false, totalIsLowerBound: false },
  }),
}));

const downloadLibraryFile = vi.fn();

vi.mock('../../../src/lib/api/library', () => ({
  getLibraryFilePreviewUrl: (projectId: string, fileId: string) =>
    `https://api.test/p/${projectId}/${fileId}`,
  downloadLibraryFile: (...args: unknown[]) => downloadLibraryFile(...args),
}));

function toolItem(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    kind: 'tool_call',
    id: 'i-1',
    toolCallId: 'tc-1',
    title: 'Tool',
    status: 'completed',
    content: [],
    locations: [],
    timestamp: 0,
    ...overrides,
  };
}

function rawOutput(payload: Record<string, unknown>): unknown {
  return [{ type: 'text', text: JSON.stringify(payload) }];
}

const readyOutput = rawOutput({
  id: 'f-1',
  filename: 'doc.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 10,
});

describe('matchToolCard registry', () => {
  it('returns DocumentCard for the three library document tools (Claude mcp__ form)', () => {
    for (const name of [
      'mcp__sam-mcp__upload_to_library',
      'mcp__sam-mcp__replace_library_file',
      'mcp__sam-mcp__display_from_library',
    ]) {
      expect(matchToolCard(toolItem({ toolName: name, rawOutput: readyOutput }))).toBe(
        DocumentCard
      );
    }
  });

  it('returns DocumentCard for the Codex slash form (<server>/<tool>)', () => {
    // Codex has no explicit toolName; the identifier arrives as the ACP title.
    for (const title of [
      'sam-mcp/display_from_library',
      'sam-mcp/upload_to_library',
      'sam-mcp-1/replace_library_file', // multi-server naming
      'sam-mcp.display_from_library', // dotted separator
      'sam-mcp:display_from_library', // colon separator
    ]) {
      expect(matchToolCard(toolItem({ title, toolName: undefined, rawOutput: readyOutput }))).toBe(
        DocumentCard
      );
    }
  });

  it('returns DocumentCard when legacy rows only have the MCP title', () => {
    expect(
      matchToolCard(
        toolItem({
          title: 'mcp__sam-mcp__display_from_library',
          toolName: undefined,
          rawOutput: readyOutput,
        })
      )
    ).toBe(DocumentCard);
  });

  it('renders the pending card before output arrives', () => {
    expect(
      matchToolCard(
        toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          status: 'in_progress',
          rawOutput: undefined,
        })
      )
    ).toBe(DocumentCard);
  });

  it('falls back (null) for non-document tools and unknown tools', () => {
    expect(matchToolCard(toolItem({ toolName: 'Read' }))).toBeNull();
    expect(matchToolCard(toolItem({ toolName: 'mcp__sam-mcp__list_library_files' }))).toBeNull();
    expect(matchToolCard(toolItem({ toolName: 'sam-mcp/list_library_files' }))).toBeNull();
    expect(matchToolCard(toolItem({ toolName: undefined }))).toBeNull();
  });

  it('falls back (null) when the name matches but the payload is unusable (shape authority)', () => {
    // A completed library tool with no fileId in any payload → generic card,
    // never a broken empty DocumentCard.
    expect(
      matchToolCard(
        toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          status: 'completed',
          rawOutput: rawOutput({ error: 'SOMETHING_ELSE' }),
        })
      )
    ).toBeNull();
  });
});

describe('DocumentCard', () => {
  // Undone after every test, also one that failed part-way.
  let restoreCanvas = () => {};
  afterEach(() => {
    restoreCanvas();
    restoreCanvas = () => {};
    resetStillTurnsForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    downloadLibraryFile.mockClear();
  });

  it('renders an inline thumbnail for image documents', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-img' },
          rawOutput: rawOutput({
            fileId: 'f-img',
            filename: 'diagram.png',
            mimeType: 'image/png',
            sizeBytes: 5000,
          }),
        })}
      />
    );

    const img = screen.getByAltText('diagram.png') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(
      `https://api.test/p/proj-1/f-img?maxBytes=${FILE_STILL_MAX_BYTES}`
    );
  });

  it('renders from legacy title + content JSON when raw metadata is absent', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          title: 'mcp__sam-mcp__display_from_library',
          content: [
            {
              type: 'content',
              text: JSON.stringify({
                fileId: 'f-legacy',
                filename: 'legacy.png',
                mimeType: 'image/png',
                sizeBytes: 2048,
                caption: 'Recovered from a stale VM agent row',
              }),
            },
          ],
        })}
      />
    );

    const img = screen.getByAltText('legacy.png') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(
      `https://api.test/p/proj-1/f-legacy?maxBytes=${FILE_STILL_MAX_BYTES}`
    );
    expect(screen.getByText('Recovered from a stale VM agent row')).toBeTruthy();
  });

  it('renders a clamped markdown source preview fetched from the preview endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve('# Auth flow\n\nStep 1 ...'),
      })
    );

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          rawInput: { filePath: '/docs/auth.md' },
          rawOutput: rawOutput({
            fileId: 'f-md',
            filename: 'auth.md',
            mimeType: 'text/markdown',
            sizeBytes: 40,
          }),
        })}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/# Auth flow/)).toBeTruthy();
    });
  });

  it('renders the markdown tier for an octet-stream file with a .md name (agent-upload bug)', async () => {
    // Agent uploads land as application/octet-stream; the extension recovers the
    // markdown tier so the clamped source preview still renders + fetches.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve('# Recovered\n\nThis previews from the filename.'),
      })
    );

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          rawInput: { filePath: '/engineering/byo-nodes/plan.md' },
          rawOutput: rawOutput({
            fileId: 'f-oct',
            filename: 'plan.md',
            mimeType: 'application/octet-stream',
            sizeBytes: 48,
          }),
        })}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/# Recovered/)).toBeTruthy();
    });
  });

  it('shows a tombstone when a markdown preview fetch returns 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404, text: () => Promise.resolve('') })
    );

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-del' },
          rawOutput: rawOutput({
            fileId: 'f-del',
            filename: 'old.md',
            mimeType: 'text/markdown',
            sizeBytes: 40,
          }),
        })}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/No longer in the library/)).toBeTruthy();
    });
  });

  it('degrades an image to the icon tier when the thumbnail fails to load', async () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-img' },
          rawOutput: rawOutput({
            fileId: 'f-img',
            filename: 'broken.png',
            mimeType: 'image/png',
            sizeBytes: 5000,
          }),
        })}
      />
    );

    // The preview fails to load (404, auth, network), and again on the one second try.
    await failStillTwice(() => screen.getByAltText('broken.png'));

    // The thumbnail is removed; the card degrades to the icon tier (filename kept), and the
    // picture is not asked for a second time as a small thumbnail.
    expect(screen.queryByAltText('broken.png')).toBeNull();
    expect(screen.getByText('broken.png')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('suppresses the inline image tier for files over the inline size cap', () => {
    // 60 MB — above FILE_PREVIEW_INLINE_MAX_BYTES (10 MB).
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-huge' },
          rawOutput: rawOutput({
            fileId: 'f-huge',
            filename: 'huge.png',
            mimeType: 'image/png',
            sizeBytes: 60 * 1024 * 1024,
          }),
        })}
      />
    );

    // No inline thumbnail; icon card with the filename instead.
    expect(screen.queryByAltText('huge.png')).toBeNull();
    expect(screen.getByText('huge.png')).toBeTruthy();
  });

  const markdownCard = (sizeBytes: number) =>
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          rawInput: { filePath: '/docs/notes.md' },
          rawOutput: rawOutput({
            fileId: 'f-md',
            filename: 'notes.md',
            mimeType: 'text/markdown',
            sizeBytes,
          }),
        })}
      />
    );

  it('reads no markdown over the inline size cap for its preview', async () => {
    const fetchMock = vi.fn(async () => new Response('# Notes'));
    vi.stubGlobal('fetch', fetchMock);
    markdownCard(60 * 1024 * 1024);

    expect(await screen.findByText('notes.md')).toBeTruthy();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('pre')).toBeNull();
  });

  it('does not show an error page as the markdown preview', async () => {
    const fetchMock = vi.fn(async () => new Response('Internal error: stack', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    markdownCard(40);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(screen.getByText('notes.md')).toBeTruthy();
    expect(screen.queryByText(/Internal error/)).toBeNull();
    expect(screen.queryByText(/No longer in the library/)).toBeNull();
  });

  it('degrades markdown to the icon tier when the preview fetch errors (non-404)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          rawInput: { filePath: '/docs/flaky.md' },
          rawOutput: rawOutput({
            fileId: 'f-md',
            filename: 'flaky.md',
            mimeType: 'text/markdown',
            sizeBytes: 40,
          }),
        })}
      />
    );

    // The card stays as an icon card (filename shown), no tombstone, no <pre>.
    await waitFor(() => {
      expect(screen.getByText('flaky.md')).toBeTruthy();
    });
    expect(screen.queryByText(/No longer in the library/)).toBeNull();
  });

  const pdfCard = (sizeBytes = 90000) =>
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-pdf' },
          rawOutput: rawOutput({
            fileId: 'f-pdf',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            sizeBytes,
          }),
        })}
      />
    );

  it('shows a PDF with its first page as a cover and its page count', async () => {
    resetPdfCoversForTests();
    resetPdfEngine();
    pdfEngine.pages = 17;
    restoreCanvas = stubCanvasDataUrl();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70])));
    vi.stubGlobal('fetch', fetchMock);

    pdfCard();

    expect(screen.getByText('report.pdf')).toBeTruthy();
    const cover = await screen.findByTestId('file-pdf-cover');
    expect(cover.getAttribute('src')).toMatch(/^data:image\/jpeg/);
    await waitFor(() =>
      expect(screen.getByTestId('file-facts').textContent).toBe('PDF · 17 pages · 88 KB')
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://api.test/p/proj-1/f-pdf?maxBytes=${FILE_STILL_MAX_BYTES}`
    );
  });

  it('draws the cover of a replaced PDF from the file as replaced', async () => {
    resetPdfCoversForTests();
    resetPdfEngine();
    restoreCanvas = stubCanvasDataUrl();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70])));
    vi.stubGlobal('fetch', fetchMock);
    const result = rawOutput({
      fileId: 'f-pdf',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 90000,
    });

    pdfCard();
    await screen.findByTestId('file-pdf-cover');
    // The same id and the same size, with other pages: the cover kept for the file before
    // must not stand in for it.
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolCallId: 'tc-replace',
          toolName: 'mcp__sam-mcp__replace_library_file',
          rawInput: { fileId: 'f-pdf' },
          rawOutput: result,
        })}
      />
    );

    await waitFor(() => expect(screen.getAllByTestId('file-pdf-cover')).toHaveLength(2));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `https://api.test/p/proj-1/f-pdf?maxBytes=${FILE_STILL_MAX_BYTES}&v=tc-replace`
    );
  });

  it('keeps a PDF on its icon when the cover cannot be drawn, and reads no PDF over the cap', async () => {
    resetPdfCoversForTests();
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    const small = pdfCard();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('file-thumb').getAttribute('data-still')).toBe('icon');
    expect(screen.getByText('report.pdf')).toBeTruthy();
    small.unmount();

    pdfCard(60 * 1024 * 1024);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('file-facts').textContent).toBe('PDF · 60 MB');
  });

  it('shows a tombstone when the PDF turns out to be deleted', async () => {
    resetPdfCoversForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    pdfCard();
    await waitFor(() => expect(screen.getByText(/No longer in the library/)).toBeTruthy());
  });

  it('shows a video as a frame with a play mark and its length', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          rawOutput: rawOutput({
            fileId: 'f-vid',
            filename: 'walkthrough.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 6_000_000,
          }),
        })}
      />
    );

    const frame = screen.getByTestId('file-video-frame');
    // A video is asked for its head, up to the preview's inline ceiling (10 MB).
    expect(frame.getAttribute('src')).toBe(
      `https://api.test/p/proj-1/f-vid?maxBytes=${10 * 1024 * 1024}#t=0.1`
    );
    expect(frame.getAttribute('preload')).toBe('metadata');
    expect(frame.hasAttribute('controls')).toBe(false);
    Object.defineProperty(frame, 'duration', { value: 125 });
    fireEvent.loadedMetadata(frame);
    expect(screen.getByTestId('file-video-length').textContent).toBe('2:05');
    // The row above keeps its typed icon: the video is asked for once, not twice.
    expect(screen.getAllByTestId('file-video-frame')).toHaveLength(1);
  });

  it('keeps HTML documents on the icon tier with an interactive hint', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-html' },
          rawOutput: rawOutput({
            fileId: 'f-html',
            filename: 'interactive.html',
            mimeType: 'text/html',
            sizeBytes: 1200,
          }),
        })}
      />
    );

    expect(screen.getByText('interactive.html')).toBeTruthy();
    expect(screen.getByText('Interactive · tap to open')).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('pre')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders the reported Codex display_from_library HTML document as a rich card', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          title: 'sam-mcp/display_from_library',
          toolName: undefined,
          rawInput: {
            fileId: '01KYVMVKXAV7217F48HMK43MRX',
            caption: 'Interactive one-document map of the SAM debug/feedback loop.',
          },
          rawOutput: rawOutput({
            fileId: '01KYVMVKXAV7217F48HMK43MRX',
            filename: 'sam-feedback-loop-map.html',
            mimeType: 'text/html; charset=utf-8',
            sizeBytes: 15357,
          }),
        })}
      />
    );

    expect(screen.getByRole('button', { name: /Open sam-feedback-loop-map\.html/ })).toBeTruthy();
    expect(screen.getByText('sam-feedback-loop-map.html')).toBeTruthy();
    expect(screen.getByText('Interactive · tap to open')).toBeTruthy();
    expect(
      screen.getByText('Interactive one-document map of the SAM debug/feedback loop.')
    ).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('pre')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders a tombstone card for FILE_NOT_FOUND', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'gone' },
          rawOutput: rawOutput({ error: 'FILE_NOT_FOUND' }),
        })}
      />
    );

    expect(screen.getByText(/No longer in the library/)).toBeTruthy();
  });

  it('renders a pending state while the tool is still running', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__upload_to_library',
          status: 'in_progress',
          rawInput: { filePath: '/docs/wip.md' },
        })}
      />
    );

    expect(screen.getByText(/Preparing wip\.md/)).toBeTruthy();
  });

  it('renders the caption when present', () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-pdf', caption: 'Section 3 covers token refresh' },
          rawOutput: rawOutput({
            fileId: 'f-pdf',
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 9000,
          }),
        })}
      />
    );

    expect(screen.getByText('Section 3 covers token refresh')).toBeTruthy();
  });

  it('opens the full-screen preview modal when clicked', async () => {
    render(
      <DocumentCard
        projectId="proj-1"
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-img' },
          rawOutput: rawOutput({
            fileId: 'f-img',
            filename: 'diagram.png',
            mimeType: 'image/png',
            sizeBytes: 5000,
          }),
        })}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Open diagram\.png/ }));

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
  });

  it('degrades to a non-clickable icon card when projectId is absent', () => {
    render(
      <DocumentCard
        item={toolItem({
          toolName: 'mcp__sam-mcp__display_from_library',
          rawInput: { fileId: 'f-img' },
          rawOutput: rawOutput({
            fileId: 'f-img',
            filename: 'diagram.png',
            mimeType: 'image/png',
            sizeBytes: 5000,
          }),
        })}
      />
    );

    // Filename still shown, but no preview image and no open button (no projectId).
    expect(screen.getByText('diagram.png')).toBeTruthy();
    expect(screen.queryByAltText('diagram.png')).toBeNull();
    expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
  });
});
