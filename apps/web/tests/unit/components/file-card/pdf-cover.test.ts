import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PDF_COVER_CACHE_ENTRIES,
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
afterEach(() => restoreCanvas());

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
});
