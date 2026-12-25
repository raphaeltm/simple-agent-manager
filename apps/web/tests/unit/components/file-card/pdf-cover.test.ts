import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PDF_COVER_CACHE_ENTRIES,
  DEFAULT_PDF_COVER_CACHE_TTL_MS,
  DEFAULT_PDF_COVER_DRAW_TIMEOUT_MS,
  DEFAULT_PDF_COVER_WIDTH_PX,
  pdfCoverFor,
  resetPdfCoversForTests,
} from '../../../../src/components/file-card/pdf-cover';
import { pdfEngine, resetPdfEngine, stubCanvasDataUrl } from '../../../helpers/pdf-engine-mock';

vi.mock('pdfjs-dist', async () =>
  (await import('../../../helpers/pdf-engine-mock')).pdfEngineModule()
);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));

const bytes = (...values: number[]) => new Uint8Array(values).buffer;
let restoreCanvas: () => void;

beforeEach(() => {
  resetPdfCoversForTests();
  resetPdfEngine();
  restoreCanvas = stubCanvasDataUrl();
});
afterEach(() => {
  restoreCanvas();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pdfCoverFor', () => {
  it('draws page one at the cover width and reports the page count', async () => {
    pdfEngine.pages = 17;
    const cover = await pdfCoverFor('file-1', async () => bytes(1, 2, 3));

    expect(cover.pages).toBe(17);
    // 600 x 800 at scale 1, drawn 240 wide.
    const height = Math.ceil((800 * DEFAULT_PDF_COVER_WIDTH_PX) / 600);
    expect(cover.url).toBe(`data:image/jpeg;base64,cover-${DEFAULT_PDF_COVER_WIDTH_PX}x${height}`);
    expect([...pdfEngine.opened[0]!]).toEqual([1, 2, 3]);
    expect(pdfEngine.workerSrc).toBe('/pdf.worker.js');
    // Annotations are not part of a cover, and the document is let go once drawn.
    expect(pdfEngine.rendered[0]!.annotationMode).toBe(0);
    expect(pdfEngine.destroyed).toBe(1);
    // Forms and the engine's own fetches stay off: a cover needs page one's drawing only.
    expect(pdfEngine.options[0]).toMatchObject({ enableXfa: false, useWorkerFetch: false });
  });

  it('never draws a cover taller than four times its width', async () => {
    // A page shaped like a ribbon: 100 wide, 100,000 long.
    pdfEngine.page = { width: 100, height: 100_000 };
    await pdfCoverFor('ribbon', async () => bytes(1));
    const drawn = pdfEngine.rendered[0]!;
    expect(drawn.height).toBeLessThanOrEqual(DEFAULT_PDF_COVER_WIDTH_PX * 4);
    expect(drawn.width).toBeGreaterThanOrEqual(1);
  });

  it('draws one page at a time, however many covers are asked for at once', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((key) => pdfCoverFor(key, async () => bytes(1))));
    expect(pdfEngine.opened).toHaveLength(4);
    expect(pdfEngine.mostOpen).toBe(1);
  });

  it('carries on drawing after a page that could not be drawn', async () => {
    pdfEngine.failOpen = true;
    await expect(pdfCoverFor('broken', async () => bytes(1))).rejects.toThrow();
    pdfEngine.failOpen = false;
    await expect(pdfCoverFor('fine', async () => bytes(1))).resolves.toMatchObject({ pages: 3 });
  });

  it('gives up on a page that will not finish drawing, and draws the next', async () => {
    // The engine is loaded first, so the clock below times the drawing alone.
    await pdfCoverFor('warm', async () => bytes(0));
    vi.useFakeTimers();
    pdfEngine.stuckRender = true;
    const stuck = pdfCoverFor('slow', async () => bytes(1));
    const failed = expect(stuck).rejects.toThrow('cover took too long');
    const next = pdfCoverFor('fine', async () => bytes(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(pdfEngine.rendered).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(DEFAULT_PDF_COVER_DRAW_TIMEOUT_MS - 1);
    // Still the slow one's turn: one page is drawn at a time.
    expect(pdfEngine.opened).toHaveLength(2);
    expect(pdfEngine.destroyed).toBe(1);

    pdfEngine.stuckRender = false;
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    // Its document is let go, which is what stops the work, and the next cover is drawn.
    expect((await next).pages).toBe(3);
    expect(pdfEngine.destroyed).toBe(3);
    expect(pdfEngine.openNow).toBe(0);
  });

  it('never draws a small page at more than twice its size', async () => {
    pdfEngine.page = { width: 40, height: 30 };
    await pdfCoverFor('tiny', async () => bytes(1));
    expect(pdfEngine.rendered[0]).toMatchObject({ width: 80, height: 60 });
  });

  it('reads a file once however many cards ask, at once or later', async () => {
    const read = vi.fn(async () => bytes(1));
    const [first, second] = await Promise.all([
      pdfCoverFor('file-1', read),
      pdfCoverFor('file-1', read),
    ]);
    const later = await pdfCoverFor('file-1', read);

    expect(read).toHaveBeenCalledTimes(1);
    expect(pdfEngine.opened).toHaveLength(1);
    expect(second).toBe(first);
    expect(later).toBe(first);
  });

  it('reads a kept cover again once it is old, so a deleted file stops being shown', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const read = vi.fn(async () => bytes(1));
    await pdfCoverFor('file-1', read);

    now.mockReturnValue(1_000_000 + DEFAULT_PDF_COVER_CACHE_TTL_MS);
    await pdfCoverFor('file-1', read);
    expect(read).toHaveBeenCalledTimes(1);

    // Deleted since: the read that the old cover would have hidden is what says so.
    now.mockReturnValue(1_000_000 + DEFAULT_PDF_COVER_CACHE_TTL_MS + 1);
    const gone = vi.fn(async (): Promise<ArrayBuffer> => {
      throw new Error('file gone');
    });
    await expect(pdfCoverFor('file-1', gone)).rejects.toThrow('file gone');
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('reads again for another version of the file', async () => {
    const read = vi.fn(async () => bytes(1));
    await pdfCoverFor('file-1|v1', read);
    await pdfCoverFor('file-1|v2', read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failure: the next card to ask reads again', async () => {
    const read = vi.fn(async () => bytes(1));
    pdfEngine.failOpen = true;
    await expect(pdfCoverFor('broken', read)).rejects.toThrow('Invalid PDF structure');
    // The document is let go even though it never opened.
    expect(pdfEngine.destroyed).toBe(1);

    pdfEngine.failOpen = false;
    await expect(pdfCoverFor('broken', read)).resolves.toMatchObject({ pages: 3 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read either', async () => {
    const read = vi
      .fn<() => Promise<ArrayBuffer>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(bytes(1));
    await expect(pdfCoverFor('flaky', read)).rejects.toThrow('offline');
    await expect(pdfCoverFor('flaky', read)).resolves.toMatchObject({ pages: 3 });
    expect(pdfEngine.opened).toHaveLength(1);
  });

  it('keeps a bounded number of covers, dropping the one used longest ago', async () => {
    const read = vi.fn(async () => bytes(1));
    const total = DEFAULT_PDF_COVER_CACHE_ENTRIES + 1;
    await pdfCoverFor('file-0', read);
    await pdfCoverFor('file-1', read);
    // Used again: file-1 is now the one used longest ago.
    await pdfCoverFor('file-0', read);
    for (let index = 2; index < total; index++) await pdfCoverFor(`file-${index}`, read);
    expect(read).toHaveBeenCalledTimes(total);

    await pdfCoverFor('file-0', read);
    expect(read).toHaveBeenCalledTimes(total);
    await pdfCoverFor('file-1', read);
    expect(read).toHaveBeenCalledTimes(total + 1);
  });

  it('keeps a local file by identity: the same File is parsed once, a copy again', async () => {
    const file = new File(['%PDF'], 'a.pdf', { type: 'application/pdf' });
    const copy = new File(['%PDF'], 'a.pdf', { type: 'application/pdf' });
    const read = vi.fn(async () => bytes(1));
    await pdfCoverFor(file, read);
    await pdfCoverFor(file, read);
    expect(read).toHaveBeenCalledTimes(1);
    await pdfCoverFor(copy, read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a local file that would not parse: it is tried again', async () => {
    const file = new File(['not a pdf'], 'a.pdf', { type: 'application/pdf' });
    const read = vi.fn(async () => bytes(1));
    pdfEngine.failOpen = true;
    await expect(pdfCoverFor(file, read)).rejects.toThrow();
    pdfEngine.failOpen = false;
    await expect(pdfCoverFor(file, read)).resolves.toMatchObject({ pages: 3 });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
