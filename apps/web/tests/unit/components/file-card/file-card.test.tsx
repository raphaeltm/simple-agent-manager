/**
 * The shared file card parts, driven the way the app drives them: a card is rendered off screen,
 * then scrolled into view. What is asserted is what the card asked the network and the PDF
 * engine for, and when.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CardFile } from '../../../../src/components/file-card/file-still';
import {
  FileStillTile,
  FileSummaryRow,
  FileThumb,
} from '../../../../src/components/file-card/FileCard';
import { resetPdfCoversForTests } from '../../../../src/components/file-card/pdf-cover';
import { FILE_PREVIEW_INLINE_MAX_BYTES, formatFileSize } from '../../../../src/lib/file-utils';
import { installIntersectionObserver } from '../../../helpers/intersection-observer';
import { pdfEngine, resetPdfEngine, stubCanvasDataUrl } from '../../../helpers/pdf-engine-mock';

vi.mock('pdfjs-dist', async () =>
  (await import('../../../helpers/pdf-engine-mock')).pdfEngineModule()
);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));

const PREVIEW = 'https://api.test/api/projects/p1/library/F1/preview';
const SIZE = 2_400_000;
const pdf = (overrides: Partial<CardFile> = {}): CardFile => ({
  name: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: SIZE,
  source: { from: 'library', url: PREVIEW, version: 'v1' },
  ...overrides,
});
const picture: CardFile = {
  name: 'chart.png',
  mimeType: 'image/png',
  sizeBytes: 40_000,
  source: { from: 'library', url: PREVIEW },
};
const video: CardFile = {
  name: 'walk.mp4',
  mimeType: 'video/mp4',
  sizeBytes: 6_000_000,
  source: { from: 'library', url: PREVIEW },
};

let screenEdge: ReturnType<typeof installIntersectionObserver>;
let restoreCanvas: () => void;
let fetchMock: ReturnType<typeof vi.fn>;
/** What the preview route answers; a test changes it before revealing a card. */
let answer: () => Response;

beforeEach(() => {
  resetPdfCoversForTests();
  resetPdfEngine();
  restoreCanvas = stubCanvasDataUrl();
  screenEdge = installIntersectionObserver();
  answer = () => new Response(new Uint8Array([37, 80, 68, 70]));
  fetchMock = vi.fn(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  restoreCanvas();
  vi.unstubAllGlobals();
});

describe('a PDF card', () => {
  it('reads nothing until it is on screen, then shows the cover and the page count', async () => {
    pdfEngine.pages = 17;
    render(<FileSummaryRow file={pdf()} />);

    const facts = screen.getByTestId('file-facts');
    expect(facts).toHaveTextContent(`PDF · ${formatFileSize(SIZE)}`);
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    // Still off screen, however often the browser reports on it.
    screenEdge.reportOffScreen();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pdfEngine.opened).toHaveLength(0);

    screenEdge.reveal();

    const cover = await screen.findByTestId('file-pdf-cover');
    expect(cover.getAttribute('src')).toMatch(/^data:image\/jpeg;base64,cover-240x/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      PREVIEW,
      expect.objectContaining({ credentials: 'include' })
    );
    await waitFor(() =>
      expect(facts).toHaveTextContent(`PDF · 17 pages · ${formatFileSize(SIZE)}`)
    );
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'pdf');
  });

  it('is read once when the same file shows in two places', async () => {
    render(
      <>
        <FileSummaryRow file={pdf()} />
        <FileSummaryRow file={pdf()} />
      </>
    );
    screenEdge.reveal();

    await waitFor(() => expect(screen.getAllByTestId('file-pdf-cover')).toHaveLength(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(pdfEngine.opened).toHaveLength(1);
  });

  it('is read again once the file has been replaced', async () => {
    const { rerender } = render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    await screen.findByTestId('file-pdf-cover');

    rerender(
      <FileSummaryRow file={pdf({ source: { from: 'library', url: PREVIEW, version: 'v2' } })} />
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('never reads the file as a row in a list, on screen or not', async () => {
    render(<FileSummaryRow file={pdf()} read={false} />);
    screenEdge.reveal();
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    expect(screen.getByTestId('file-facts')).toHaveTextContent(`PDF · ${formatFileSize(SIZE)}`);
  });

  it('never reads a file above the inline ceiling', async () => {
    const big = FILE_PREVIEW_INLINE_MAX_BYTES + 1;
    render(<FileSummaryRow file={pdf({ sizeBytes: big })} />);
    screenEdge.reveal();
    await Promise.resolve();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-facts')).toHaveTextContent(`PDF · ${formatFileSize(big)}`);
  });

  it('says so when the file turns out to be deleted', async () => {
    answer = () => new Response(null, { status: 404 });
    const onGone = vi.fn();
    render(<FileSummaryRow file={pdf()} onGone={onGone} />);
    screenEdge.reveal();

    await waitFor(() => expect(onGone).toHaveBeenCalledTimes(1));
    expect(pdfEngine.opened).toHaveLength(0);
  });

  it('keeps its icon when the bytes are not a PDF, and a server fault is not "deleted"', async () => {
    const onGone = vi.fn();
    pdfEngine.failOpen = true;
    const { unmount } = render(<FileSummaryRow file={pdf()} onGone={onGone} />);
    screenEdge.reveal();
    await waitFor(() => expect(pdfEngine.destroyed).toBe(1));
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    expect(screen.queryByTestId('file-pdf-cover')).toBeNull();
    unmount();

    pdfEngine.failOpen = false;
    answer = () => new Response(null, { status: 500 });
    render(<FileSummaryRow file={pdf()} onGone={onGone} />);
    screenEdge.reveal();
    // The failure was not kept: this card asked again.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    expect(onGone).not.toHaveBeenCalled();
  });

  it('parses a local PDF from the file itself, with no request', async () => {
    const local = new File(['%PDF-1.7'], 'draft.pdf', { type: 'application/pdf' });
    const onMedia = vi.fn();
    render(
      <FileThumb
        file={{
          name: local.name,
          mimeType: local.type,
          sizeBytes: local.size,
          source: { from: 'local', file: local },
        }}
        size="sm"
        onMedia={onMedia}
      />
    );
    screenEdge.reveal();

    await screen.findByTestId('file-pdf-cover');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(new TextDecoder().decode(pdfEngine.opened[0])).toBe('%PDF-1.7');
    await waitFor(() =>
      expect(onMedia).toHaveBeenLastCalledWith({ pages: 3, duration: undefined })
    );
  });
});

describe('a picture or video tile', () => {
  it('requests the picture only once it is on screen', () => {
    render(<FileStillTile file={picture} alt="The chart" />);
    expect(screen.getByTestId('file-still-tile')).toHaveAttribute('data-still', 'image');
    expect(screen.queryByRole('img')).toBeNull();

    screenEdge.reveal();

    const img = screen.getByRole('img', { name: 'The chart' });
    expect(img).toHaveAttribute('src', PREVIEW);
    expect(img).toHaveAttribute('loading', 'lazy');
    // A picture is the browser's own request: the card code fetches nothing.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tells its owner when the picture will not draw', () => {
    const onFailed = vi.fn();
    render(<FileStillTile file={picture} alt="The chart" onFailed={onFailed} />);
    screenEdge.reveal();
    fireEvent.error(screen.getByRole('img'));
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('shows a video as a frame with a play mark, asking for its head only', () => {
    render(<FileStillTile file={video} alt="Walkthrough" />);
    expect(screen.queryByTestId('file-video-frame')).toBeNull();

    screenEdge.reveal();

    const frame = screen.getByTestId('file-video-frame') as HTMLVideoElement;
    // Just past the start, so a fade-in is not a black frame.
    expect(frame).toHaveAttribute('src', `${PREVIEW}#t=0.1`);
    expect(frame).toHaveAttribute('preload', 'metadata');
    expect(frame).not.toHaveAttribute('controls');
    expect(frame).not.toHaveAttribute('autoplay');
    expect(frame.muted).toBe(true);
    expect(frame).toHaveAttribute('aria-hidden', 'true');
    // The frame is hidden from assistive technology: the name is given beside it.
    expect(screen.getByText('Walkthrough')).toHaveClass('sr-only');
    expect(screen.queryByTestId('file-video-length')).toBeNull();

    Object.defineProperty(frame, 'duration', { value: 65, configurable: true });
    fireEvent.loadedMetadata(frame);
    expect(screen.getByTestId('file-video-length')).toHaveTextContent('1:05');
  });

  it('shows no length for a video the browser cannot measure', () => {
    render(<FileStillTile file={video} alt="Walkthrough" />);
    screenEdge.reveal();
    const frame = screen.getByTestId('file-video-frame');
    Object.defineProperty(frame, 'duration', { value: Number.POSITIVE_INFINITY });
    fireEvent.loadedMetadata(frame);
    expect(screen.queryByTestId('file-video-length')).toBeNull();
  });

  it('is nothing for a file that is not a picture or a video', () => {
    const { container } = render(<FileStillTile file={pdf()} alt="Report" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is nothing for a picture above the ceiling: large media is not read for a card', () => {
    const { container } = render(
      <FileStillTile
        file={{ ...picture, sizeBytes: FILE_PREVIEW_INLINE_MAX_BYTES + 1 }}
        alt="Huge"
      />
    );
    screenEdge.reveal();
    expect(container).toBeEmptyDOMElement();
  });
});

describe('the summary row', () => {
  it('reports a video length in its facts once the frame has loaded', () => {
    render(<FileSummaryRow file={video} />);
    screenEdge.reveal();
    const frame = screen.getByTestId('file-video-frame');
    Object.defineProperty(frame, 'duration', { value: 40 });
    fireEvent.loadedMetadata(frame);
    expect(screen.getByTestId('file-facts')).toHaveTextContent(
      `Video · 0:40 · ${formatFileSize(6_000_000)}`
    );
  });

  it('falls back to the typed icon when a thumbnail will not draw', () => {
    render(<FileSummaryRow file={picture} />);
    screenEdge.reveal();
    fireEvent.error(screen.getByTestId('file-thumb').querySelector('img')!);
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
  });

  it('shows a given title, with the filename before the facts', () => {
    render(<FileSummaryRow file={pdf()} title="The proposal" lead="report.pdf" caption="Ask" />);
    expect(screen.getByText('The proposal')).toBeInTheDocument();
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('Ask')).toBeInTheDocument();
  });
});
