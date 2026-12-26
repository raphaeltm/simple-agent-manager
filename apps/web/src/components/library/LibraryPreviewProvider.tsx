/**
 * Opens Library files over whatever screen referenced them, instead of navigating to the Library.
 *
 * The open preview lives in the browser history entry's state, at the same URL: opening pushes an
 * entry and closing goes back to the one before it. So a phone's Back button closes the preview,
 * the URL never becomes the Library, and the page underneath is never remounted (its scroll
 * position, half-typed text and selection survive). Existing entry state is kept, because pages
 * read their own keys from it (`InboxPage`, `useInboxWalk`).
 *
 * A file opened from a gallery (`FileGalleryScope`) can be paged to the others in it. Paging
 * replaces the open file in the same history entry, so one Back still closes the viewer, and
 * scrolls the page underneath to the card of the file now open, so closing shows where the
 * reader got to.
 *
 * One provider for the whole app means one viewer: every reference (inbox chips, idea Related
 * rows, comment threads, workflow outputs, markdown links) calls `useLibraryPreview()` rather than
 * each mounting `LibraryFilePreview` itself.
 */
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useLocation, useNavigate } from 'react-router';

import { importWithRetry } from '../../lib/lazy-with-retry';
import { projectLibraryFilePath } from '../../lib/project-routes';
import type { GalleryPaging, GallerySide } from '../shared-file-viewer/GalleryNav';
import { FileGalleryContext, FileGalleryStore, markLanding } from './file-gallery';
import {
  type FilePreviewRequest,
  isSentPreview,
  LIBRARY_PREVIEW_STATE_KEY,
  LibraryPreviewContext,
  readFilePreview as readPreview,
} from './library-preview-context';

// The viewer (markdown, media, comments) loads when a file is first opened, not with the app
// shell this provider sits in.
const LibraryFilePreview = lazy(async () => ({
  default: (await importWithRetry(() => import('./LibraryFilePreview'))).LibraryFilePreview,
}));

const SentFilePreview = lazy(async () => ({
  default: (await importWithRetry(() => import('../sent-attachments/SentFilePreview')))
    .SentFilePreview,
}));

function withoutPreview(state: unknown): Record<string, unknown> | null {
  if (!state || typeof state !== 'object') return null;
  const rest: Record<string, unknown> = { ...(state as Record<string, unknown>) };
  delete rest[LIBRARY_PREVIEW_STATE_KEY];
  return Object.keys(rest).length > 0 ? rest : null;
}

/** React Router's key for the first entry of a tab: there is nothing behind it to go back to. */
const FIRST_ENTRY_KEY = 'default';

export function LibraryPreviewProvider({ children }: Readonly<{ children: ReactNode }>) {
  const location = useLocation();
  const navigate = useNavigate();
  const preview = readPreview(location.state);

  // Read through a ref so `openLibraryFile` keeps one identity across navigations: every
  // reference on the page consumes it, and a new identity per navigation would re-render them all.
  const locationRef = useRef(location);
  locationRef.current = location;

  const [gallery] = useState(() => new FileGalleryStore());
  // Whether the reader paged away from the card they opened: closing then shows them the new one.
  const pagedRef = useRef(false);

  // The gallery file last asked for. A navigation shows a moment after it is asked for, so quick
  // presses step from here; stepping from the file still on screen would lose all but the first.
  const targetRef = useRef<string | undefined>(undefined);

  // What had focus on the page when the preview session began. A link inside one preview can
  // replace it with another file; focus must still go back to the page control, not to a link in
  // a viewer that no longer exists.
  const openerRef = useRef<HTMLElement | null>(null);

  const openLibraryFile = useCallback(
    (request: FilePreviewRequest) => {
      const current = locationRef.current;
      const replacing = readPreview(current.state) !== null;
      // A new session records its opener, wherever it is (it may sit in the Library page's own
      // viewer); a replacement keeps the session's opener.
      if (!replacing) {
        // The file's own card where there is one: Safari does not focus a link that is tapped.
        openerRef.current =
          (request.galleryItemId ? gallery.element(request.galleryItemId) : null) ??
          (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        pagedRef.current = false;
      }
      targetRef.current = request.galleryItemId;
      const galleryId = gallery.galleryOf(request.galleryItemId) ?? undefined;
      const base = withoutPreview(current.state) ?? {};
      navigate(
        { pathname: current.pathname, search: current.search, hash: current.hash },
        // Opening over an open preview replaces it, so one Back still returns to the page.
        {
          replace: replacing,
          state: { ...base, [LIBRARY_PREVIEW_STATE_KEY]: { ...request, galleryId } },
        }
      );
    },
    [gallery, navigate]
  );

  const close = useCallback(() => {
    // The entry holding the preview was pushed over the page it was opened from, so going back
    // returns there. The first entry of a tab has nothing behind it; drop the key instead.
    if (location.key !== FIRST_ENTRY_KEY) {
      navigate(-1);
      return;
    }
    navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: withoutPreview(location.state) }
    );
  }, [location.hash, location.key, location.pathname, location.search, location.state, navigate]);

  const isOpen = preview !== null;
  useEffect(() => {
    if (isOpen) return;
    // The viewer hands focus back to whatever it captured on mount; after a replaced preview that
    // is gone, so return it to the page control that started the session.
    const opener = openerRef.current;
    openerRef.current = null;
    const paged = pagedRef.current;
    pagedRef.current = false;
    targetRef.current = undefined;
    if (!opener?.isConnected) return;
    if (document.activeElement !== opener) opener.focus({ preventScroll: true });
    if (paged) {
      opener.scrollIntoView?.({ block: 'center' });
      markLanding(opener);
    } else {
      // Earlier turns read meanwhile can have pushed it off the screen, in a browser that does
      // not hold the page still for content added above. A no-op while it is in view.
      opener.scrollIntoView?.({ block: 'nearest' });
    }
  }, [isOpen]);

  const pageBy = useCallback(
    (by: number, shownId: string) => {
      const from = gallery.place(targetRef.current) ?? gallery.place(shownId);
      const id = from?.ids[from.index + by];
      const request = id ? gallery.request(id) : null;
      if (!request) return;
      pagedRef.current = true;
      openLibraryFile({ ...request, galleryItemId: id });
    },
    [gallery, openLibraryFile]
  );

  const openInLibrary = useCallback(() => {
    if (!preview || isSentPreview(preview)) return;
    // Keep the thread a comment link opened on, so the Library opens with it too.
    navigate(
      projectLibraryFilePath(
        preview.projectId,
        preview.fileId,
        preview.commentThreadId ?? undefined
      )
    );
  }, [navigate, preview]);

  return (
    <FileGalleryContext.Provider value={gallery}>
      <LibraryPreviewContext.Provider value={openLibraryFile}>
        {children}
        {preview && (
          <OpenPreview
            preview={preview}
            gallery={gallery}
            openerRef={openerRef}
            pagedRef={pagedRef}
            onPageBy={pageBy}
            onOpenInLibrary={openInLibrary}
            onClose={close}
          />
        )}
      </LibraryPreviewContext.Provider>
    </FileGalleryContext.Provider>
  );
}

/** The open file, and its place in the gallery it was opened from. */
function OpenPreview({
  preview,
  gallery,
  openerRef,
  pagedRef,
  onPageBy,
  onOpenInLibrary,
  onClose,
}: {
  preview: FilePreviewRequest;
  gallery: FileGalleryStore;
  openerRef: RefObject<HTMLElement | null>;
  pagedRef: RefObject<boolean>;
  /** Steps from the file last asked for; `shownId` is where to start after a reload. */
  onPageBy: (by: number, shownId: string) => void;
  onOpenInLibrary: () => void;
  onClose: () => void;
}) {
  // Only while a file is open: cards coming and going cost nothing otherwise.
  const version = useSyncExternalStore(gallery.subscribe, gallery.getVersion);
  void version; // The store's contents, which React cannot see change.
  const itemId = gallery.itemOf(preview);
  const navFocus = useRef<GallerySide | null>(null);
  const paging = useMemo<GalleryPaging | undefined>(() => {
    void version;
    const place = gallery.place(itemId);
    if (!place || !itemId) return undefined;
    return {
      index: place.index,
      count: place.ids.length,
      more: place.more,
      wrap: false,
      navFocus,
      onStep: (by) => onPageBy(by, itemId),
    };
  }, [gallery, itemId, onPageBy, version]);

  // The page follows the open file, and keeps to it when earlier turns load in above. After the
  // viewers' own effects: the one replaced has handed focus back to the page by now.
  useEffect(() => {
    const card = itemId ? gallery.element(itemId) : null;
    if (!card) return;
    // Also after a reload, which forgets what opened the file: closing still returns to it.
    openerRef.current = card;
    if (pagedRef.current) card.scrollIntoView?.({ block: 'center' });
  }, [gallery, itemId, openerRef, pagedRef, version]);

  return (
    <Suspense fallback={null}>
      {isSentPreview(preview) ? (
        <SentFilePreview request={preview} paging={paging} onClose={onClose} />
      ) : (
        <LibraryFilePreview
          // A different file or thread opens a fresh viewer, so its panel and focus start anew.
          key={`${preview.projectId}:${preview.fileId}:${preview.commentThreadId ?? ''}`}
          projectId={preview.projectId}
          fileId={preview.fileId}
          filename={preview.filename}
          commentThreadId={preview.commentThreadId ?? null}
          presentation="overlay"
          onOpenInLibrary={onOpenInLibrary}
          paging={paging}
          onClose={onClose}
        />
      )}
    </Suspense>
  );
}
