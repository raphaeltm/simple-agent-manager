/**
 * The shared file card parts, driven the way the app drives them: a card is rendered off screen,
 * then scrolled into view. What is asserted is what the card asked the network and the PDF
 * engine for, and when.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CardFile } from '../../../../src/components/file-card/file-still';
import {
  FileStillTile,
  FileSummaryRow,
  FileThumb,
} from '../../../../src/components/file-card/FileCard';
import { resetPdfCoversForTests } from '../../../../src/components/file-card/pdf-cover';
import {
  DEFAULT_FILE_STILL_MAX_CONCURRENT_READS,
  DEFAULT_FILE_STILL_READ_TIMEOUT_MS,
  DEFAULT_FILE_STILL_RETRY_DELAY_MS,
  FILE_STILL_MAX_BYTES,
  resetStillTurnsForTests,
} from '../../../../src/components/file-card/still-queue';
import { FILE_PREVIEW_INLINE_MAX_BYTES, formatFileSize } from '../../../../src/lib/file-utils';
import { holdRequests, releaseRequests } from '../../../../src/lib/request-gate';
import { installIntersectionObserver } from '../../../helpers/intersection-observer';
import { pdfEngine, resetPdfEngine, stubCanvasDataUrl } from '../../../helpers/pdf-engine-mock';
import { failStillTwice } from '../../../helpers/still-read';

vi.mock('pdfjs-dist', async () =>
  (await import('../../../helpers/pdf-engine-mock')).pdfEngineModule()
);
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));

const PREVIEW = 'https://api.test/api/projects/p1/library/F1/preview';
/** What a card asks the preview for: the file, and the most of it the card will take. */
const PICTURE_READ = `${PREVIEW}?maxBytes=${FILE_STILL_MAX_BYTES}`;
const VIDEO_READ = `${PREVIEW}?maxBytes=${FILE_PREVIEW_INLINE_MAX_BYTES}`;
const SIZE = 2_400_000;
const pdf = (overrides: Partial<CardFile> = {}): CardFile => ({
  name: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: SIZE,
  source: { from: 'stored', url: PREVIEW, version: 'v1' },
  ...overrides,
});
const picture: CardFile = {
  name: 'chart.png',
  mimeType: 'image/png',
  sizeBytes: 40_000,
  source: { from: 'stored', url: PREVIEW },
};
const video: CardFile = {
  name: 'walk.mp4',
  mimeType: 'video/mp4',
  sizeBytes: 6_000_000,
  source: { from: 'stored', url: PREVIEW },
};

let screenEdge: ReturnType<typeof installIntersectionObserver>;
let restoreCanvas: () => void;
let fetchMock: ReturnType<typeof vi.fn>;
/** What the preview route answers; a test changes it before revealing a card. */
let answer: () => Response;

const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  resetPdfCoversForTests();
  resetStillTurnsForTests();
  resetPdfEngine();
  restoreCanvas = stubCanvasDataUrl();
  screenEdge = installIntersectionObserver();
  answer = () => new Response(new Uint8Array([37, 80, 68, 70]));
  fetchMock = vi.fn(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  releaseRequests();
  vi.useRealTimers();
  restoreCanvas();
  vi.unstubAllGlobals();
});

describe('a PDF card', () => {
  it('starts its read, and the clock on it, only when the identity is confirmed', async () => {
    holdRequests();
    fakeClock();
    render(<FileSummaryRow file={pdf()} />);
    act(() => screenEdge.reveal());
    await pass(DEFAULT_FILE_STILL_READ_TIMEOUT_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.useRealTimers();
    act(() => releaseRequests());
    expect(await screen.findByTestId('file-pdf-cover')).toBeInTheDocument();
  });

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
    // The request states the card's ceiling and the version it means: the API refuses a file
    // that has grown past the ceiling since the card learned its size.
    expect(fetchMock).toHaveBeenCalledWith(
      `${PICTURE_READ}&v=v1`,
      expect.objectContaining({ credentials: 'include' })
    );
    await waitFor(() =>
      expect(facts).toHaveTextContent(`PDF · 17 pages · ${formatFileSize(SIZE)}`)
    );
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'pdf');
  });

  it('drops the page count when the file is replaced by one that has none', async () => {
    pdfEngine.pages = 17;
    const { rerender } = render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    const facts = screen.getByTestId('file-facts');
    await waitFor(() => expect(facts).toHaveTextContent('17 pages'));

    // The same Library id now holds a spreadsheet.
    rerender(
      <FileSummaryRow file={pdf({ name: 'figures.csv', mimeType: 'text/csv', sizeBytes: 900 })} />
    );

    await waitFor(() => expect(facts).not.toHaveTextContent('pages'));
    expect(facts).toHaveTextContent(`CSV · ${formatFileSize(900)}`);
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
      <FileSummaryRow file={pdf({ source: { from: 'stored', url: PREVIEW, version: 'v2' } })} />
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

  it('never reads a file above the card ceiling', async () => {
    const big = FILE_STILL_MAX_BYTES + 1;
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

  it('tries once more, after a pause, when the API had no room for the read', async () => {
    fakeClock();
    const answers = [new Response(null, { status: 429 }), new Response(new Uint8Array([37, 80]))];
    answer = () => answers.shift() ?? new Response(null, { status: 429 });
    render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Not before the pause is over.
    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    expect(await screen.findByTestId('file-pdf-cover')).toBeInTheDocument();
  });

  it('asks no third time: a card the API still has no room for keeps its icon', async () => {
    fakeClock();
    answer = () => new Response(null, { status: 429 });
    render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS);
    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS * 5);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
  });

  it('gives up a read that does not finish in time, and the next card asks again', async () => {
    fakeClock();
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          signals.push(init.signal!);
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const { unmount } = render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    await pass(DEFAULT_FILE_STILL_READ_TIMEOUT_MS - 1);
    expect(signals[0]!.aborted).toBe(false);
    await pass(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    unmount();

    // The failure was not kept, and its turn was given back.
    render(<FileSummaryRow file={pdf()} />);
    screenEdge.reveal();
    await pass(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows the newer file while it loads, and never an older cover over a newer one', async () => {
    const reads: { resolve: (r: Response) => void }[] = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => reads.push({ resolve })));
    const bytesOf = () => new Response(new Uint8Array([37, 80]));
    const at = (version: string, size: number) =>
      pdf({ sizeBytes: size, source: { from: 'stored', url: PREVIEW, version } });

    const { rerender } = render(<FileSummaryRow file={at('v1', 1000)} />);
    screenEdge.reveal();
    await waitFor(() => expect(reads).toHaveLength(1));
    pdfEngine.page = { width: 600, height: 600 };
    reads[0]!.resolve(bytesOf());
    const first = await screen.findByTestId('file-pdf-cover');
    expect(first.getAttribute('src')).toContain('cover-240x240');

    // Replaced: the old cover is not shown for the new file while that is read.
    rerender(<FileSummaryRow file={at('v2', 2000)} />);
    expect(screen.queryByTestId('file-pdf-cover')).toBeNull();
    await waitFor(() => expect(reads).toHaveLength(2));
    pdfEngine.page = { width: 600, height: 1200 };
    reads[1]!.resolve(bytesOf());
    const second = await screen.findByTestId('file-pdf-cover');
    expect(second.getAttribute('src')).toContain('cover-240x480');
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
    expect(img).toHaveAttribute('src', PICTURE_READ);
    // A picture is the browser's own request: the card code fetches nothing.
    expect(fetchMock).not.toHaveBeenCalled();
    // Near the screen counts, in the viewport and in a scrolling pane alike.
    expect(screenEdge.options()).toContainEqual({ rootMargin: '200px', scrollMargin: '200px' });
  });

  it('keeps what it read when it scrolls away again, and stops watching', () => {
    render(<FileStillTile file={picture} alt="The chart" />);
    expect(screenEdge.watching()).toBe(1);
    screenEdge.reveal();
    expect(screenEdge.watching()).toBe(0);
    screenEdge.reportOffScreen();
    expect(screen.getByRole('img', { name: 'The chart' })).toBeInTheDocument();
  });

  it('tries a picture that will not draw once more after a pause, then tells its owner', async () => {
    fakeClock();
    const onFailed = vi.fn();
    render(<FileStillTile file={picture} alt="The chart" onFailed={onFailed} />);
    screenEdge.reveal();
    const first = screen.getByRole('img');
    fireEvent.error(first);
    // No broken picture is left showing while the pause runs, and nobody is told yet.
    expect(screen.queryByRole('img')).toBeNull();
    expect(onFailed).not.toHaveBeenCalled();

    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS - 1);
    expect(screen.queryByRole('img')).toBeNull();
    await pass(1);
    const second = screen.getByRole('img');
    expect(second).not.toBe(first);
    expect(second).toHaveAttribute('src', PICTURE_READ);

    fireEvent.error(second);
    expect(onFailed).toHaveBeenCalledTimes(1);
    // Twice is all: nothing more is asked for.
    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS * 5);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });

  it('keeps the picture when the second try draws', async () => {
    fakeClock();
    const onFailed = vi.fn();
    render(<FileStillTile file={picture} alt="The chart" onFailed={onFailed} />);
    screenEdge.reveal();
    fireEvent.error(screen.getByRole('img'));
    await pass(DEFAULT_FILE_STILL_RETRY_DELAY_MS);
    fireEvent.load(screen.getByRole('img'));
    await pass(DEFAULT_FILE_STILL_READ_TIMEOUT_MS * 2);
    expect(screen.getByRole('img', { name: 'The chart' })).toBeInTheDocument();
    expect(onFailed).not.toHaveBeenCalled();
  });

  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...picture,
      source: { from: 'stored' as const, url: `${PREVIEW}?n=${index}` },
    }));

  it('reads three Library files at a time: the next starts when one is done', () => {
    expect(DEFAULT_FILE_STILL_MAX_CONCURRENT_READS).toBe(3);
    render(
      <>
        {many(5).map((file, index) => (
          <FileStillTile key={index} file={file} alt={`Picture ${index}`} />
        ))}
      </>
    );
    screenEdge.reveal();
    const shown = () => screen.queryAllByRole('img').map((img) => img.getAttribute('alt'));
    expect(shown()).toEqual(['Picture 0', 'Picture 1', 'Picture 2']);

    fireEvent.load(screen.getByRole('img', { name: 'Picture 1' }));
    expect(shown()).toEqual(['Picture 0', 'Picture 1', 'Picture 2', 'Picture 3']);
    // A picture that fails gives its turn up too.
    fireEvent.error(screen.getByRole('img', { name: 'Picture 0' }));
    expect(shown()).toEqual(['Picture 1', 'Picture 2', 'Picture 3', 'Picture 4']);
  });

  it('gives a turn back when its card leaves before the file arrives', () => {
    const { rerender } = render(
      <>
        {many(4).map((file, index) => (
          <FileStillTile key={index} file={file} alt={`Picture ${index}`} />
        ))}
      </>
    );
    screenEdge.reveal();
    expect(screen.queryByRole('img', { name: 'Picture 3' })).toBeNull();
    rerender(<FileStillTile key={3} file={many(4)[3]!} alt="Picture 3" />);
    expect(screen.getByRole('img', { name: 'Picture 3' })).toBeInTheDocument();
  });

  it('does not let a file that never answers hold its turn for ever', async () => {
    fakeClock();
    render(
      <>
        {many(4).map((file, index) => (
          <FileStillTile key={index} file={file} alt={`Picture ${index}`} />
        ))}
      </>
    );
    screenEdge.reveal();
    await pass(DEFAULT_FILE_STILL_READ_TIMEOUT_MS - 1);
    expect(screen.queryByRole('img', { name: 'Picture 3' })).toBeNull();
    await pass(1);
    expect(screen.getByRole('img', { name: 'Picture 3' })).toBeInTheDocument();
    // The slow ones carry on: a slow connection still gets its pictures.
    expect(screen.getByRole('img', { name: 'Picture 0' })).toBeInTheDocument();
  });

  it('never makes a local file wait: it costs the API nothing', () => {
    const local = (name: string): CardFile => {
      const file = new File(['x'], name, { type: 'image/png' });
      return { name, mimeType: 'image/png', source: { from: 'local', file } };
    };
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:local');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    render(
      <>
        {['a.png', 'b.png', 'c.png', 'd.png', 'e.png'].map((name) => (
          <FileStillTile key={name} file={local(name)} alt={name} />
        ))}
      </>
    );
    screenEdge.reveal();
    expect(screen.getAllByRole('img')).toHaveLength(5);
  });

  it('asks for a replaced file again, where the address alone would show the old one', () => {
    const at = (version: string): CardFile => ({
      ...video,
      source: { from: 'stored', url: PREVIEW, version },
    });
    const { rerender } = render(<FileStillTile file={at('v1')} alt="Walkthrough" />);
    screenEdge.reveal();
    expect(screen.getByTestId('file-video-frame')).toHaveAttribute(
      'src',
      `${VIDEO_READ}&v=v1#t=0.1`
    );

    rerender(<FileStillTile file={at('v2')} alt="Walkthrough" />);

    expect(screen.getByTestId('file-video-frame')).toHaveAttribute(
      'src',
      `${VIDEO_READ}&v=v2#t=0.1`
    );
  });

  it('shows a video as a frame with a play mark, asking for its head only', () => {
    render(<FileStillTile file={video} alt="Walkthrough" />);
    expect(screen.queryByTestId('file-video-frame')).toBeNull();

    screenEdge.reveal();

    const frame = screen.getByTestId('file-video-frame') as HTMLVideoElement;
    // Just past the start, so a fade-in is not a black frame.
    expect(frame).toHaveAttribute('src', `${VIDEO_READ}#t=0.1`);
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

  it("holds a video's turn until its frame is there, not just its length", () => {
    render(
      <>
        {many(4).map((file, index) => (
          <FileStillTile
            key={index}
            file={{ ...video, source: file.source }}
            alt={`Clip ${index}`}
          />
        ))}
      </>
    );
    screenEdge.reveal();
    const frames = () => screen.getAllByTestId('file-video-frame');
    expect(frames()).toHaveLength(3);
    fireEvent.loadedMetadata(frames()[0]!);
    expect(frames()).toHaveLength(3);
    fireEvent.loadedData(frames()[0]!);
    expect(frames()).toHaveLength(4);
  });

  it('falls back when a video frame will not load, after one more try', async () => {
    const onFailed = vi.fn();
    render(<FileStillTile file={video} alt="Walkthrough" onFailed={onFailed} />);
    screenEdge.reveal();
    await failStillTwice(() => screen.getByTestId('file-video-frame'));
    expect(onFailed).toHaveBeenCalledTimes(1);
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

  it('is nothing for a picture above the card ceiling: it is not downloaded for a card', () => {
    const { container } = render(
      <FileStillTile file={{ ...picture, sizeBytes: FILE_STILL_MAX_BYTES + 1 }} alt="Huge" />
    );
    screenEdge.reveal();
    expect(container).toBeEmptyDOMElement();
  });

  it('is nothing for a video above the inline ceiling, and a frame up to it', () => {
    const { container, unmount } = render(
      <FileStillTile file={{ ...video, sizeBytes: FILE_PREVIEW_INLINE_MAX_BYTES + 1 }} alt="Huge" />
    );
    screenEdge.reveal();
    expect(container).toBeEmptyDOMElement();
    unmount();

    render(
      <FileStillTile file={{ ...video, sizeBytes: FILE_PREVIEW_INLINE_MAX_BYTES }} alt="Long" />
    );
    screenEdge.reveal();
    expect(screen.getByTestId('file-video-frame')).toBeInTheDocument();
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

  it('falls back to the typed icon when a thumbnail will not draw', async () => {
    render(<FileSummaryRow file={picture} />);
    screenEdge.reveal();
    await failStillTwice(() => screen.getByTestId('file-thumb').querySelector('img')!);
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
  });

  it('falls back to the typed icon when a video thumbnail will not load', async () => {
    render(<FileSummaryRow file={video} />);
    screenEdge.reveal();
    await failStillTwice(() => screen.getByTestId('file-video-frame'));
    expect(screen.getByTestId('file-thumb')).toHaveAttribute('data-still', 'icon');
    expect(screen.queryByTestId('file-video-frame')).toBeNull();
  });

  it('shows a given title, with the filename before the facts', () => {
    render(<FileSummaryRow file={pdf()} title="The proposal" lead="report.pdf" caption="Ask" />);
    expect(screen.getByText('The proposal')).toBeInTheDocument();
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('Ask')).toBeInTheDocument();
  });
});
