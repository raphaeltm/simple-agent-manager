/**
 * A PDF's cover: its first page drawn to a small image in the browser, and its page count.
 *
 * The PDF engine (pdfjs-dist, about 400 KB plus its worker) is its own chunk. Nothing here is
 * fetched until the first cover is asked for, and file cards ask only once a PDF card is on
 * screen, so a session that never shows a PDF never downloads it.
 *
 * Covers are kept for the life of the page, newest first up to a bound: a card that scrolls away
 * and back, or the same file shown in two places, reads the file once.
 */
import { positiveIntEnv } from '../project-chat/attachments/attachment-kind';

export const DEFAULT_PDF_COVER_WIDTH_PX = 240;
export const DEFAULT_PDF_COVER_CACHE_ENTRIES = 32;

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
/** A page is never drawn larger than twice its own size, however small it is. */
const MAX_UPSCALE = 2;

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
  try {
    const document_ = await task.promise;
    const page = await document_.getPage(1);
    const natural = page.getViewport({ scale: 1 });
    const scale = Math.min(PDF_COVER_WIDTH_PX / natural.width, MAX_UPSCALE);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    // Annotations (links, form fields) are not part of a cover.
    await page.render({ canvas, viewport, annotationMode: engine.AnnotationMode.DISABLE }).promise;
    return { url: canvas.toDataURL('image/jpeg', 0.82), pages: document_.numPages };
  } finally {
    await task.destroy();
  }
}

/** Remote files by key, oldest first (a Map keeps insertion order). */
const byKey = new Map<string, Promise<PdfCover>>();
/** Local files by identity: gone with the `File` itself. */
const byFile = new WeakMap<File, Promise<PdfCover>>();

function remember(key: string, cover: Promise<PdfCover>): void {
  byKey.delete(key);
  byKey.set(key, cover);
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
  const known = typeof key === 'string' ? byKey.get(key) : byFile.get(key);
  if (known) {
    if (typeof key === 'string') remember(key, known);
    return known;
  }
  const cover = read().then(drawCover);
  if (typeof key === 'string') remember(key, cover);
  else byFile.set(key, cover);
  cover.catch(() => {
    if (typeof key === 'string') {
      if (byKey.get(key) === cover) byKey.delete(key);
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
}
