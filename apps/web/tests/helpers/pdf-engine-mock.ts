/**
 * A stand-in for pdfjs-dist with the calls the cover code makes. A test file installs it with
 *
 *   vi.mock('pdfjs-dist', async () => (await import('../../helpers/pdf-engine-mock')).pdfEngineModule());
 *   vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf.worker.js' }));
 *
 * `pdfEngine.loads` counts how often the module was really imported: it stays 0 until something
 * asks for a cover.
 */
export const pdfEngine = {
  /** Times the engine module was imported. */
  loads: 0,
  /** The bytes handed to `getDocument`, one entry per document opened. */
  opened: [] as Uint8Array[],
  /** What else `getDocument` was told, one entry per document opened. */
  options: [] as Record<string, unknown>[],
  /** Documents open and not yet let go, and the most there were at once. */
  openNow: 0,
  mostOpen: 0,
  /** What `render` was asked to draw. */
  rendered: [] as { width: number; height: number; annotationMode: unknown }[],
  destroyed: 0,
  /** Page count of every document. */
  pages: 3,
  /** Size of page one at scale 1. */
  page: { width: 600, height: 800 },
  /** Opening a document fails: the bytes are not a PDF. */
  failOpen: false,
  /** Drawing a page never finishes: a file built to be slow. */
  stuckRender: false,
  workerSrc: '',
};

export function resetPdfEngine() {
  Object.assign(pdfEngine, {
    opened: [],
    options: [],
    openNow: 0,
    mostOpen: 0,
    rendered: [],
    destroyed: 0,
    pages: 3,
    page: { width: 600, height: 800 },
    failOpen: false,
    stuckRender: false,
  });
}

export function pdfEngineModule() {
  pdfEngine.loads += 1;
  return {
    GlobalWorkerOptions: {
      get workerSrc() {
        return pdfEngine.workerSrc;
      },
      set workerSrc(value: string) {
        pdfEngine.workerSrc = value;
      },
    },
    AnnotationMode: { DISABLE: 0, ENABLE: 1 },
    getDocument: ({ data, ...options }: { data: Uint8Array } & Record<string, unknown>) => {
      pdfEngine.opened.push(data);
      pdfEngine.options.push(options);
      pdfEngine.openNow += 1;
      pdfEngine.mostOpen = Math.max(pdfEngine.mostOpen, pdfEngine.openNow);
      return {
        promise: pdfEngine.failOpen
          ? Promise.reject(new Error('Invalid PDF structure'))
          : Promise.resolve({
              numPages: pdfEngine.pages,
              getPage: async () => ({
                getViewport: ({ scale }: { scale: number }) => ({
                  width: pdfEngine.page.width * scale,
                  height: pdfEngine.page.height * scale,
                }),
                render: ({
                  canvas,
                  annotationMode,
                }: {
                  canvas: HTMLCanvasElement;
                  annotationMode: unknown;
                }) => {
                  pdfEngine.rendered.push({
                    width: canvas.width,
                    height: canvas.height,
                    annotationMode,
                  });
                  return {
                    promise: pdfEngine.stuckRender
                      ? new Promise<void>(() => {})
                      : Promise.resolve(),
                  };
                },
              }),
            }),
        destroy: async () => {
          pdfEngine.openNow -= 1;
          pdfEngine.destroyed += 1;
        },
      };
    },
  };
}

/** jsdom has no canvas: give `toDataURL` an answer that says what was drawn. */
export function stubCanvasDataUrl() {
  const original = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function toDataURL(this: HTMLCanvasElement) {
    return `data:image/jpeg;base64,cover-${this.width}x${this.height}`;
  };
  return () => {
    HTMLCanvasElement.prototype.toDataURL = original;
  };
}
