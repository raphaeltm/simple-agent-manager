/**
 * A PDF's cover: its first page drawn to a small image in the browser, and its page count.
 *
 * The PDF engine (pdfjs-dist, about 400 KB plus its worker) is its own chunk. Nothing here is
 * fetched until the first cover is asked for, and file cards ask only once a PDF card is on
 * screen, so a session that never shows a PDF never downloads it.
 *
 * Covers are kept for a while, newest first up to a bound: a card that scrolls away and back,
 * or the same file shown in two places, reads the file once. A kept cover is read again after
 * `PDF_COVER_CACHE_TTL_MS`, so a file deleted or withdrawn since stops being shown from memory.
 */
import { positiveIntEnv } from '../../lib/positive-int-env';

export const DEFAULT_PDF_COVER_WIDTH_PX = 240;
export const DEFAULT_PDF_COVER_CACHE_ENTRIES = 32;
export const DEFAULT_PDF_COVER_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_PDF_COVER_DRAW_TIMEOUT_MS = 10_000;

/** Width the first page is drawn at. A cover is shown about 44 CSS px wide. */
const PDF_COVER_WIDTH_PX = positiveIntEnv(
  import.meta.env.VITE_PDF_COVER_WIDTH_PX,
  DEFAULT_PDF_COVER_WIDTH_PX
);
/** Covers kept in memory (each is a JPEG data URL of a few tens of KB). */
const PDF_COVER_CACHE_ENTRIES = positiveIntEnv(
  import.meta.env.VITE_PDF_COVER_CACHE_ENTRIES,
  DEFAULT_PDF_COVER_CACHE_ENTRIES
);
/** How long a kept cover of a Library file is shown without reading the file again. */
const PDF_COVER_CACHE_TTL_MS = positiveIntEnv(
  import.meta.env.VITE_PDF_COVER_CACHE_TTL_MS,
  DEFAULT_PDF_COVER_CACHE_TTL_MS
);
/**
 * The longest one cover may take to parse and draw. Pages are drawn one at a time, so a file
 * built to be slow would otherwise hold up every cover after it.
 */
const PDF_COVER_DRAW_TIMEOUT_MS = positiveIntEnv(
  import.meta.env.VITE_PDF_COVER_DRAW_TIMEOUT_MS,
  DEFAULT_PDF_COVER_DRAW_TIMEOUT_MS
);
/** A page is never drawn larger than twice its own size, however small it is. */
const MAX_UPSCALE = 2;
/**
 * A cover is never taller than this many times its width. A page shaped like a ribbon would
 * otherwise ask for a canvas as tall as the page is long.
 */
const MAX_COVER_HEIGHT_RATIO = 4;
/** JPEG quality of the cover: small, and sharp enough at the size a cover is shown. */
const COVER_JPEG_QUALITY = 0.82;

export interface PdfCover {
  /** A `data:` URL, so it needs no revoking and survives the card that asked for it. */
  url: string;
  pages: number;
}

type PdfEngine = typeof import('pdfjs-dist');

let enginePromise: Promise<PdfEngine> | null = null;

/**
 * A plain dynamic import, not `importWithRetry`: that helper reloads the page when a chunk is
 * stale after a deploy, which is right for a route and wrong for a decoration. A cover that
 * cannot load its engine leaves the card on its typed icon; the next cover tries again.
 */
function loadEngine(): Promise<PdfEngine> {
  enginePromise ??= Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ])
    .then(([engine, worker]) => {
      engine.GlobalWorkerOptions.workerSrc = worker.default;
      return engine;
    })
    .catch((error: unknown) => {
      enginePromise = null;
      throw error;
    });
  return enginePromise;
}

async function drawCover(data: ArrayBuffer): Promise<PdfCover> {
  const engine = await loadEngine();
  // XFA forms and the engine's own fetches are off: a cover needs the first page's drawing only.
  const task = engine.getDocument({
    data: new Uint8Array(data),
    enableXfa: false,
    useWorkerFetch: false,
  });
  const draw = async (): Promise<PdfCover> => {
    const document_ = await task.promise;
    const page = await document_.getPage(1);
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(
      PDF_COVER_WIDTH_PX / natural.width,
      (PDF_COVER_WIDTH_PX * MAX_COVER_HEIGHT_RATIO) / natural.height,
      MAX_UPSCALE
    );
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    // Annotations (links, form fields) are not part of a cover.
    await page.render({ canvas, viewport, annotationMode: engine.AnnotationMode.DISABLE }).promise;
    return { url: canvas.toDataURL('image/jpeg', COVER_JPEG_QUALITY), pages: document_.numPages };
  };
  let clock: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<never>((_, reject) => {
    clock = setTimeout(() => reject(new Error('cover took too long')), PDF_COVER_DRAW_TIMEOUT_MS);
  });
  const drawing = draw();
  // Ended by the clock, the drawing fails later, when its worker is destroyed below.
  drawing.catch(() => undefined);
  try {
    return await Promise.race([drawing, outOfTime]);
  } finally {
    clearTimeout(clock);
    // Destroying the task stops its worker: the work ends with the budget, not only the wait.
    await task.destroy();
  }
}

/** One page is drawn at a time: each drawing starts its own worker and holds the file's bytes. */
let lastDrawing: Promise<unknown> = Promise.resolve();
function drawInTurn(data: ArrayBuffer): Promise<PdfCover> {
  const drawing = lastDrawing.then(() => drawCover(data));
  lastDrawing = drawing.catch(() => undefined);
  return drawing;
}

interface Kept {
  cover: Promise<PdfCover>;
  /** When the file was read for it. */
  at: number;
}

/** Remote files by key, oldest first (a Map keeps insertion order). */
const byKey = new Map<string, Kept>();
/** Local files by identity: gone with the `File` itself. */
const byFile = new WeakMap<File, Promise<PdfCover>>();

function remember(key: string, kept: Kept): void {
  byKey.delete(key);
  byKey.set(key, kept);
  while (byKey.size > PDF_COVER_CACHE_ENTRIES) {
    const oldest = byKey.keys().next().value;
    if (oldest === undefined) break;
    byKey.delete(oldest);
  }
}

/**
 * The cover for one file. `key` names a remote file (and the version of it); a local `File` is
 * its own key. `read` gives the file's bytes and is called at most once per file while its
 * cover is kept. A failure is not kept, so the next card to ask reads again.
 */
export function pdfCoverFor(
  key: string | File,
  read: () => Promise<ArrayBuffer>
): Promise<PdfCover> {
  if (typeof key === 'string') {
    const kept = byKey.get(key);
    if (kept && Date.now() - kept.at <= PDF_COVER_CACHE_TTL_MS) {
      remember(key, kept);
      return kept.cover;
    }
  } else {
    const known = byFile.get(key);
    if (known) return known;
  }
  const cover = read().then(drawInTurn);
  if (typeof key === 'string') remember(key, { cover, at: Date.now() });
  else byFile.set(key, cover);
  cover.catch(() => {
    if (typeof key === 'string') {
      if (byKey.get(key)?.cover === cover) byKey.delete(key);
    } else if (byFile.get(key) === cover) {
      byFile.delete(key);
    }
  });
  return cover;
}

/** For tests: forget every cover and the loaded engine. */
export function resetPdfCoversForTests(): void {
  byKey.clear();
  enginePromise = null;
  lastDrawing = Promise.resolve();
}
