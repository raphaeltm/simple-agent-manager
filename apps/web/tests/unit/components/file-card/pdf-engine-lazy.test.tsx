/**
 * The PDF engine is its own chunk and must not be fetched by a session that shows no PDF.
 * Its own file: the count below is of real imports of the module, which happen once per file.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FileSummaryRow } from '../../../../src/components/file-card/FileCard';
import { resetPdfCoversForTests } from '../../../../src/components/file-card/pdf-cover';
import { installIntersectionObserver } from '../../../helpers/intersection-observer';
import { pdfEngine, stubCanvasDataUrl } from '../../../helpers/pdf-engine-mock';

vi.mock('pdfjs-dist', async () =>
  (await import('../../../helpers/pdf-engine-mock')).pdfEngineModule()
);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));

let restoreCanvas: () => void;
beforeEach(() => {
  resetPdfCoversForTests();
  restoreCanvas = stubCanvasDataUrl();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70])))
  );
});
afterEach(() => {
  restoreCanvas();
  vi.unstubAllGlobals();
});

it('loads the PDF engine only once a PDF card is on screen', async () => {
  const screenEdge = installIntersectionObserver();
  const source = (id: string) => ({ from: 'library' as const, url: `https://api.test/${id}` });
  render(
    <>
      <div data-testid="picture">
        <FileSummaryRow
          file={{ name: 'a.png', mimeType: 'image/png', sizeBytes: 10, source: source('a') }}
        />
      </div>
      <div data-testid="document">
        <FileSummaryRow
          file={{ name: 'b.pdf', mimeType: 'application/pdf', sizeBytes: 10, source: source('b') }}
        />
      </div>
    </>
  );
  expect(pdfEngine.loads).toBe(0);

  // A picture on screen with a PDF still below the fold: no engine.
  screenEdge.reveal(screen.getByTestId('picture'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pdfEngine.loads).toBe(0);

  screenEdge.reveal(screen.getByTestId('document'));
  await screen.findByTestId('file-pdf-cover');
  expect(pdfEngine.loads).toBe(1);
});
