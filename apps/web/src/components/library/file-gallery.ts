/**
 * The files of one conversation as one list, so an open file can be paged to the one before or
 * after it whichever message it belongs to (`LibraryPreviewProvider`).
 *
 * Each file card inside a `FileGalleryScope` registers itself. The order is where the cards are
 * on the page, read when it is needed: a conversation loads its earlier turns late, and nothing
 * then has to be told to renumber.
 */
import { createContext, type RefObject, useContext, useEffect, useId, useRef } from 'react';

import type { FilePreviewRequest } from './library-preview-context';

interface GalleryItem {
  galleryId: string;
  /** Null while the card has nothing to open (a file that is gone). */
  element: () => HTMLElement | null;
  request: () => FilePreviewRequest;
}

export interface GalleryPlace {
  /** Every file of the open file's gallery, in page order. */
  ids: string[];
  index: number;
}

export class FileGalleryStore {
  private readonly items = new Map<string, GalleryItem>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  register(id: string, item: GalleryItem): () => void {
    this.items.set(id, item);
    this.changed();
    return () => {
      this.items.delete(id);
      this.changed();
    };
  }

  element(id: string): HTMLElement | null {
    return this.items.get(id)?.element() ?? null;
  }

  request(id: string): FilePreviewRequest | null {
    return this.items.get(id)?.request() ?? null;
  }

  galleryOf(id: string | undefined): string | null {
    return (id && this.items.get(id)?.galleryId) || null;
  }

  /** Where `id` is among the files of its gallery, or null when it is not on the page. */
  place(id: string | undefined): GalleryPlace | null {
    const galleryId = this.galleryOf(id);
    if (!id || !galleryId) return null;
    const found: { id: string; element: HTMLElement }[] = [];
    for (const [itemId, item] of this.items) {
      const element = item.galleryId === galleryId ? item.element() : null;
      if (element?.isConnected) found.push({ id: itemId, element });
    }
    found.sort((a, b) =>
      a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
    const ids = found.map((item) => item.id);
    const index = ids.indexOf(id);
    return index < 0 ? null : { ids, index };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getVersion = (): number => this.version;

  private changed() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

/** The app's one store, from `LibraryPreviewProvider`. Null outside it: files open alone. */
export const FileGalleryContext = createContext<FileGalleryStore | null>(null);

/** Which gallery the cards below belong to (`FileGalleryScope`). */
export const FileGalleryScopeContext = createContext<string | null>(null);

/**
 * Puts a file card in the gallery around it. Attach `ref` to the control that opens the file and
 * open it with `galleryItemId`; both do nothing outside a gallery.
 */
export function useFileGalleryItem<T extends HTMLElement>(
  request: FilePreviewRequest
): { ref: RefObject<T | null>; galleryItemId: string | undefined } {
  const store = useContext(FileGalleryContext);
  const galleryId = useContext(FileGalleryScopeContext);
  const id = useId();
  const ref = useRef<T>(null);
  const latest = useRef(request);
  useEffect(() => {
    latest.current = request;
  });
  useEffect(() => {
    if (!store || !galleryId) return;
    return store.register(id, {
      galleryId,
      element: () => ref.current,
      request: () => latest.current,
    });
  }, [store, galleryId, id]);
  return { ref, galleryItemId: store && galleryId ? id : undefined };
}

/** A card the reader was just taken to is marked for a moment (`markLanding`). */
export const GALLERY_LANDING =
  'data-[gallery-landed]:outline-3 data-[gallery-landed]:-outline-offset-3 data-[gallery-landed]:outline-[var(--sam-count-active)]';

const DEFAULT_GALLERY_LANDING_MS = 2_500;
const configuredLandingMs = Number.parseInt(import.meta.env.VITE_GALLERY_LANDING_MS ?? '', 10);
const GALLERY_LANDING_MS =
  Number.isFinite(configuredLandingMs) && configuredLandingMs >= 0
    ? configuredLandingMs
    : DEFAULT_GALLERY_LANDING_MS;

/** Marks the card a reader lands on when they close a file they paged to. */
export function markLanding(element: HTMLElement) {
  element.dataset.galleryLanded = '';
  setTimeout(() => delete element.dataset.galleryLanded, GALLERY_LANDING_MS);
}
