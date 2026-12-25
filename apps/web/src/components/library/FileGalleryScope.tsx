/**
 * Everything below is one gallery: a file opened from any card in it pages to the others with
 * the arrow keys or the viewer's buttons, in the order they are on the page.
 */
import { type ReactNode, useContext, useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';

import { FileGalleryContext, FileGalleryScopeContext } from './file-gallery';
import { readFilePreview } from './library-preview-context';

export function FileGalleryScope({
  children,
  onOpenChange,
}: {
  children: ReactNode;
  /** Whether one of this gallery's files is open: the time to load the rest of the page. */
  onOpenChange?: (open: boolean) => void;
}) {
  const id = useId();
  return (
    <FileGalleryScopeContext.Provider value={id}>
      {children}
      {onOpenChange && <OpenWatch galleryId={id} onOpenChange={onOpenChange} />}
    </FileGalleryScopeContext.Provider>
  );
}

const noSubscription = () => () => {};
const noVersion = () => 0;

/** A leaf, so a navigation or a card arriving re-renders this and not the conversation. */
function OpenWatch({
  galleryId,
  onOpenChange,
}: {
  galleryId: string;
  onOpenChange: (open: boolean) => void;
}) {
  const store = useContext(FileGalleryContext);
  const { state } = useLocation();
  useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getVersion ?? noVersion);
  const open = store?.galleryOf(readFilePreview(state)?.galleryItemId) === galleryId;
  const report = useRef(onOpenChange);
  useEffect(() => {
    report.current = onOpenChange;
  });
  useEffect(() => report.current(open), [open]);
  return null;
}
