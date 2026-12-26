/**
 * Everything below is one gallery: a file opened from any card in it pages to the others with
 * the arrow keys or the viewer's buttons, in the order they are on the page.
 */
import { type ReactNode, useContext, useEffect, useRef } from 'react';
import { useLocation } from 'react-router';

import { FileGalleryContext, FileGalleryScopeContext } from './file-gallery';
import { readFilePreview } from './library-preview-context';

export function FileGalleryScope({
  id,
  children,
  more = false,
  onOpenChange,
}: {
  /**
   * Names the gallery, and stays the same over a reload: an open file is then still known to be
   * from here while its card is on a page not loaded yet.
   */
  id: string;
  children: ReactNode;
  /** There are turns not on the page yet, so the count of files is not final ("3 of 9+"). */
  more?: boolean;
  /** Whether one of this gallery's files is open: the time to load the rest of the page. */
  onOpenChange?: (open: boolean) => void;
}) {
  const store = useContext(FileGalleryContext);
  useEffect(() => {
    store?.setMore(id, more);
  }, [store, id, more]);
  useEffect(() => () => store?.setMore(id, false), [store, id]);
  return (
    <FileGalleryScopeContext.Provider value={id}>
      {children}
      {onOpenChange && <OpenWatch galleryId={id} onOpenChange={onOpenChange} />}
    </FileGalleryScopeContext.Provider>
  );
}

/** A leaf, so a navigation re-renders this and not the conversation. */
function OpenWatch({
  galleryId,
  onOpenChange,
}: {
  galleryId: string;
  onOpenChange: (open: boolean) => void;
}) {
  const { state } = useLocation();
  const open = readFilePreview(state)?.galleryId === galleryId;
  const report = useRef(onOpenChange);
  useEffect(() => {
    report.current = onOpenChange;
  });
  useEffect(() => report.current(open), [open]);
  return null;
}
