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
  /** What `render` was asked to draw. */
  rendered: [] as { width: number; height: number; annotationMode: unknown }[],
  destroyed: 0,
  /** Page count of every document. */
  pages: 3,
  /** Size of page one at scale 1. */
  page: { width: 600, height: 800 },
  /** Opening a document fails: the bytes are not a PDF. */
  failOpen: false,
  workerSrc: '',
};

export function resetPdfEngine() {
  Object.assign(pdfEngine, {
    opened: [],
    rendered: [],
    destroyed: 0,
    pages: 3,
    page: { width: 600, height: 800 },
    failOpen: false,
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
    getDocument: ({ data }: { data: Uint8Array }) => {
      pdfEngine.opened.push(data);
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
                  return { promise: Promise.resolve() };
                },
              }),
            }),
        destroy: async () => {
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
